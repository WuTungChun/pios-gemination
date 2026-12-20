package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Match the entire trimmed reply. The value says whether the client may
// retry below the error limit. Gemini also uses the last sentence to decline
// requests, so it always carries X-Should-Retry: false.
var geminiErrorReplies = map[string]bool{
	"I encountered an error doing what you asked. Could you try again?":                           true,
	"Sorry, something went wrong. Please try your request again.":                                 true,
	"I seem to be encountering an error. Can I try something else for you?":                       true,
	"I'm having a hard time fulfilling your request. Can I help you with something else instead?": false,
}

type gateway struct {
	keyDigest         [sha256.Size]byte
	driver            browserDriver
	policy            trafficPolicy
	limits            modelLimits
	maxPromptBytes    int
	compactionEnabled bool
	continuationTTL   time.Duration
	streamKeepalive   time.Duration
	browserTimeout    time.Duration
	browserIdleTTL    time.Duration
	browserTelemetry  bool
	metrics           runtimeMetrics
	now               func() time.Time
	sorryPath         string
	continuationPath  string
	modelsPath        string
	requests          requestJournal
	memory            *memoryStore
	active            chan struct{}
	sendGate          chan struct{}
	groupMu           sync.Mutex
	group             *accountGroup
	groupClosing      bool
	// Only hold stateMu for the shared receipts, timings and cooldowns.
	stateMu            sync.Mutex
	receipts           continuationCache
	conversations      map[string]bool
	errorReplies       int // consecutive turns Gemini ended with an error sentence
	lastErrorReply     time.Time
	errorCooldownUntil time.Time
	sorryUntil         time.Time
	lastSendStart      time.Time
	// webModels are the modes the picker listed in the latest reply that listed any.
	webModelsMu sync.Mutex
	webModels   []listedModel
}

func newGateway(apiKey string, driver browserDriver, settings gatewaySettings, now func() time.Time) *gateway {
	scope := driver.stateScope
	if scope == "" {
		scope = driver.accountLock
	}
	contPath := continuationStorePath(settings.traffic.stateDir, scope)
	modelsPath := modelsStorePath(settings.traffic.stateDir, scope)
	slots := max(1, settings.maxConcurrentPerAccount)
	journal := newRequestJournal(settings.traffic.stateDir, driver.accountLock, sha256.Sum256([]byte(apiKey)))
	journal.parallel = slots > 1 || settings.browserIdleTTL > 0
	return &gateway{
		keyDigest: sha256.Sum256([]byte(apiKey)), driver: driver, policy: settings.traffic, limits: settings.limits,
		maxPromptBytes: settings.maxPromptBytes, compactionEnabled: settings.compactionEnabled,
		continuationTTL: settings.continuationTTL, streamKeepalive: settings.streamKeepalive, now: now,
		browserTimeout: settings.browserTimeout, browserIdleTTL: settings.browserIdleTTL, browserTelemetry: settings.browserTelemetry,
		sorryPath: egressCooldownPath(settings.traffic.stateDir, driver.egress), continuationPath: contPath, modelsPath: modelsPath,
		requests: journal,
		memory:   newMemoryStore(settings.traffic.stateDir, sha256.Sum256([]byte(apiKey))),
		receipts: loadContinuationCache(contPath, now()), webModels: loadWebModels(modelsPath), active: make(chan struct{}, slots),
		sendGate: make(chan struct{}, 1), conversations: make(map[string]bool),
	}
}

func (g *gateway) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, _ *http.Request) {
		mode := "off"
		if g.compactionEnabled {
			mode = "auto"
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"status":                     "ok",
			"max_concurrent_per_account": cap(g.active),
			"context_window":             g.limits.contextWindow,
			"max_output_tokens":          g.limits.outputTokens,
			"max_prompt_bytes":           g.maxPromptBytes,
			"context_compaction":         mode,
		})
	})
	mux.HandleFunc("GET /v1/runtime-metrics", g.authenticated(g.runtimeMetrics))
	mux.HandleFunc("GET /v1/models", g.authenticated(g.listModels))
	mux.HandleFunc("GET /v1/models/{id}", g.authenticated(g.getModel))
	mux.HandleFunc("GET /v1/capabilities", g.authenticated(g.capabilities))
	mux.HandleFunc("POST /v1/chat/completions", g.authenticated(g.idempotentCompletion))
	mux.HandleFunc("POST /v1/responses", g.authenticated(g.idempotentResponses))
	mux.HandleFunc("POST /v1/messages", g.authenticatedAnthropic(g.idempotentAnthropic))
	mux.HandleFunc("POST /v1/messages/count_tokens", g.authenticatedAnthropic(g.anthropicCountTokens))
	mux.HandleFunc("GET /v1beta/models", g.authenticatedGemini(g.listGeminiModels))
	mux.HandleFunc("GET /v1beta/models/{id}", g.authenticatedGemini(g.getGeminiModel))
	mux.HandleFunc("POST /v1beta/models/{tail...}", g.authenticatedGemini(g.handleGeminiTail))
	mux.HandleFunc("GET /v1beta1/models", g.authenticatedGemini(g.listGeminiModels))
	mux.HandleFunc("GET /v1beta1/models/{id}", g.authenticatedGemini(g.getGeminiModel))
	mux.HandleFunc("POST /v1beta1/models/{tail...}", g.authenticatedGemini(g.handleGeminiTail))
	mux.HandleFunc("POST /v1beta1/projects/{project}/locations/{location}/publishers/google/models/{tail...}", g.authenticatedGemini(g.handleGeminiTail))
	mux.HandleFunc("POST /v1/projects/{project}/locations/{location}/publishers/google/models/{tail...}", g.authenticatedGemini(g.handleGeminiTail))
	g.registerMemoryRoutes(mux)
	mux.HandleFunc("POST /v1/sessions/{session}/chat/completions", g.authenticated(func(w http.ResponseWriter, r *http.Request) { g.managedCompletion(w, r, g.complete, "") }))
	g.registerSessionReads(mux, g.listModels, g.getModel, g.capabilities)
	return mux
}

func (g *gateway) fitPrompt(request submission, rawPrompt string, receipt *continuationReceipt) (string, *continuationReceipt, compactionResult, *apiError) {
	nativeOverflow := g.compactionEnabled && receipt != nil && receipt.promptBytes > 0 && receipt.promptBytes+len(rawPrompt) > g.limits.nativeContextBytes()
	if request.preserveContext {
		if len(request.prompt) > g.maxPromptBytes {
			return "", nil, compactionResult{}, promptTooLongError(g.maxPromptBytes)
		}
		if nativeOverflow {
			return request.prompt, nil, compactionResult{}, nil
		}
		return rawPrompt, receipt, compactionResult{}, nil
	}
	if len(rawPrompt) <= g.maxPromptBytes && !nativeOverflow {
		return rawPrompt, receipt, compactionResult{}, nil
	}
	if g.compactionEnabled {
		targetBytes := g.maxPromptBytes
		if nativeOverflow {
			targetBytes = min(g.maxPromptBytes, max(1024, (g.limits.nativeContextBytes()*2)/3))
		}
		if compacted, ok := compactSubmission(request, targetBytes); ok {
			return compacted.prompt, nil, compacted, nil
		}
	}
	if len(rawPrompt) <= g.maxPromptBytes {
		return rawPrompt, receipt, compactionResult{}, nil
	}
	return "", nil, compactionResult{}, promptTooLongError(g.maxPromptBytes)
}

func (g *gateway) idempotentResponses(w http.ResponseWriter, r *http.Request) {
	g.withProtocolIdempotency(w, r, responsesResponder{}, func(w http.ResponseWriter, r *http.Request) {
		g.completeWithParser(w, r, responsesResponder{}, readResponsesSubmission)
	}, "")
}

func (g *gateway) idempotentAnthropic(w http.ResponseWriter, r *http.Request) {
	g.withProtocolIdempotency(w, r, anthropicResponder{}, func(w http.ResponseWriter, r *http.Request) {
		g.completeWithParser(w, r, anthropicResponder{}, readAnthropicSubmission)
	}, "")
}

func (g *gateway) complete(w http.ResponseWriter, r *http.Request) {
	g.completeWithParser(w, r, openAIChatResponder{}, readSubmission)
}

func (g *gateway) completeWithParser(
	w http.ResponseWriter,
	r *http.Request,
	responder protocolResponder,
	parse func(http.ResponseWriter, *http.Request) (submission, *apiError),
) {
	if responder == nil {
		responder = openAIChatResponder{}
	}
	target := w
	if !isJournalResponse(w) {
		if existing, ok := w.(*protocolResponseWriter); !ok || existing.responder == nil {
			target = &protocolResponseWriter{ResponseWriter: w, responder: responder}
		}
	}
	request, problem := parse(target, r)
	if problem != nil {
		writeAPIError(target, problem)
		return
	}
	g.completeRequest(target, r, request, false)
}

// reserved is used only by the pool after it owns this gateway's active slot.
func (g *gateway) completeRequest(w http.ResponseWriter, r *http.Request, request submission, reserved bool) {
	started := time.Now()
	stage := "admission"
	g.metrics.requests.Add(1)
	defer func() { g.metrics.finish(stage, time.Since(started)) }()
	webModel, _, listed := g.webModelForSubmission(request)
	if !listed {
		writeAPIError(w, modelNotFound)
		return
	}
	choice, problem := chooseWebModelForSubmission(webModel, request)
	if problem != nil {
		writeAPIError(w, problem)
		return
	}
	if !reserved {
		select {
		case g.active <- struct{}{}:
			defer func() { <-g.active }()
		default:
			refuseRetry(w, 0)
			writeAPIError(w, browserBusy)
			return
		}
	}
	release := g.lockSubmission(r)
	if release == nil {
		failTurnResponse(w, nil, true, browserError(r.Context().Err()))
		return
	}
	defer release()
	// Validate before waiting, then resolve the receipt again under the
	// cross-process account lease. Another gateway may have advanced it.
	if _, _, _, problem := g.selectTurn(request, choice, false); problem != nil {
		if problem == browserBusy {
			refuseRetry(w, 0)
		}
		writeAPIError(w, problem)
		return
	}
	stage = "spacing_or_cooldown"
	if !g.waitForSend(w, r) {
		return
	}
	stage = "account_lease"
	group, err := g.joinAccount()
	if err != nil {
		refuseRetry(w, 0)
		writeAPIError(w, browserError(err))
		return
	}
	reusable := false
	defer func() { g.leaveAccount(reusable) }()
	stage = "continuation_or_prompt"
	prompt, receipt, compacted, problem := g.selectTurn(request, choice, true)
	if problem != nil {
		if problem == browserBusy {
			refuseRetry(w, 0)
		}
		writeAPIError(w, problem)
		return
	}
	var continuation *browserContinuation
	priorPromptBytes := 0
	if receipt != nil {
		defer g.releaseConversation(receipt.ID)
		if g.now().Before(receipt.expires) {
			continuation = &receipt.browserContinuation
			priorPromptBytes = receipt.promptBytes
		} else {
			// The spacing wait can outlive the receipt.
			receipt = nil
			compacted = compactionResult{}
			prompt, _, compacted, problem = g.fitPrompt(request, request.prompt, nil)
			if problem != nil {
				writeAPIError(w, problem)
				return
			}
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), g.browserTimeout)
	defer cancel()
	// A request sent again after an error turn may not be resent in a new chat,
	// so with the default limit one client request reaches Gemini at most twice.
	// Without listed modes the page lists the picker's; a web mode needs them listed.
	g.webModelsMu.Lock()
	listModels := len(g.webModels) == 0
	g.webModelsMu.Unlock()
	if err := ctx.Err(); err != nil {
		failTurnResponse(w, nil, true, browserError(err))
		return
	}
	if g.refuseDuringCooldown(w) {
		return
	}
	g.stateMu.Lock()
	allowResend := group.driver == nil && request.tools.nonce == "" && continuation == nil && g.errorReplies == 0 && !isJournalResponse(w)
	g.stateMu.Unlock()
	stage = "dispatch_journal"
	if err := prepareJournalDispatch(w); err != nil {
		var spacing *poolDispatchWait
		if errors.As(err, &spacing) {
			refuseRetry(w, spacing.wait)
			writeAPIError(w, poolCooling)
			return
		}
		writeProtocolIdempotencyError(w, request.protocol(), http.StatusServiceUnavailable, "idempotency_store_unavailable", "The dispatch marker could not be persisted. Nothing was sent.")
		return
	}
	// Journal I/O can take time. A sibling may have recorded a cooldown
	// since admission. No browser has received this turn yet.
	if group.driver != nil && !g.readyToDispatch(w, ctx, reserved) {
		if capture, ok := w.(*journalResponseWriter); ok {
			capture.notSent = true
		}
		return
	}
	stage = "driver"
	g.metrics.dispatches.Add(1)
	if continuation != nil {
		g.metrics.continuations.Add(1)
	}
	// Never repeat a tool request even if the first send has no visible acknowledgement.
	reply, sse, err := g.runDriverWithKeepalive(ctx, w, request.stream, request.model, continuation != nil, compacted.compactedTurns, driverInput{
		Prompt:              prompt,
		TurnNonce:           request.tools.nonce,
		IncludeConversation: request.trackConversation,
		IncludeMetrics:      g.browserTelemetry,
		Continuation:        continuation,
		AllowResend:         allowResend,
		Parallel:            group.driver,
		OnStart:             func() { g.metrics.driverStarts.Add(1) },
		OnSent: func() {
			g.metrics.observedSends.Add(1)
			g.noteSend(g.now())
			release()
		},
		MinSendIntervalMS: (min(g.policy.minInterval, g.browserTimeout) + time.Millisecond - 1).Milliseconds(),
		BrowserTimeoutMS:  g.browserTimeout.Milliseconds(),
		CooldownPath:      g.sorryPath,
		WebModel:          choice,
		ListModels:        listModels,
	}, group.lease, request.protocol())
	if err == nil {
		g.metrics.observeBrowser(reply.telemetry)
		if group.driver == nil {
			g.metrics.observedSends.Add(uint64(reply.sends))
		}
		observeJournalReply(w)
	} else {
		observeJournalNoSend(w, err)
	}
	g.stateMu.Lock()
	if continuation != nil && g.receipts.consume(receipt.key) {
		// Even a failed send may have advanced the native conversation.
		saveContinuationCache(g.continuationPath, g.receipts, g.now())
	}
	g.stateMu.Unlock()
	// A failed driver may have sent before losing the reply. Keep the full
	// interval from its exit when it cannot report a verified send.
	g.noteSend(g.now().Add(-reply.lastSendAge))
	if g.refuseAfterBrowserCooldown(w, sse, err) {
		stage = "upstream_cooldown"
		return
	}
	if errors.Is(err, errDriverModelMismatch) {
		// The picker no longer lists the modes as they were; none is offered
		// until a reply lists them again.
		g.rememberWebModels(nil)
	}
	if err != nil {
		failTurnResponse(w, sse, true, browserError(err))
		return
	}
	if reply.models != nil {
		g.rememberWebModels(reply.models)
	}
	resendable, failed := geminiErrorReplies[strings.TrimSpace(reply.text)]
	// Record every answer under the account lock, including successful turns
	// that break a run of consecutive errors across parallel tabs.
	final := g.recordAnswer(failed, reply.sends > 1)
	if failed {
		stage = "upstream_error_reply"
		final = final || !resendable || isJournalResponse(w)
		message := "Gemini Web answered with its own error message. Send the request again."
		if final {
			message = "Gemini Web answered with its own error message. Do not send this request again automatically."
		}
		failTurnResponse(w, sse, final, &apiError{http.StatusBadGateway, "upstream_error", "gemini_error_reply", message})
		return
	}
	stage = "reply_validation"
	parsed, valid := request.tools.parseReply(reply.text)
	if !valid {
		failTurnResponse(w, sse, true, &apiError{http.StatusBadGateway, "upstream_error", "invalid_browser_tool_reply", "Browser reply did not satisfy the requested tool policy."})
		return
	}
	if len(parsed.calls) == 0 {
		validatedText, problem := validateStructuredReply(parsed.text, request.responseFormat)
		if problem != nil {
			failTurnResponse(w, sse, true, problem)
			return
		}
		parsed.text = validatedText
	}
	effectivePromptBytes := len(prompt)
	if continuation != nil {
		if priorPromptBytes > 0 {
			effectivePromptBytes = priorPromptBytes + len(prompt)
		} else {
			effectivePromptBytes = max(len(request.prompt), len(prompt))
		}
	}
	responder := request.protocol()
	msg := responder.prepareMessage(completionMessage{Role: "assistant", Content: parsed.text, ToolCalls: parsed.calls})
	usage, completionBytes := estimateCompletionUsage(effectivePromptBytes, msg)
	// Rejection notes, argument normalization and suppressed parallel calls alter
	// the public transcript. Replay it on the next request so the native web turn
	// cannot retain calls or arguments that the client never received.
	if !parsed.hasRejectionNote && !parsed.transcriptChanged {
		issued := requestMessage{Role: "assistant", Content: parsed.text, ToolCalls: msg.ToolCalls}
		replyHash := sha256.Sum256([]byte(reply.text))
		g.stateMu.Lock()
		before := len(g.receipts)
		if request.rememberTurn(&g.receipts, choice, issued, reply.conversation, replyHash, effectivePromptBytes+completionBytes, g.continuationTTL, g.now()) || len(g.receipts) < before {
			// Persist removals too. Conflicting histories invalidate both receipts.
			saveContinuationCache(g.continuationPath, g.receipts, g.now())
		}
		g.stateMu.Unlock()
	}
	setGatewayResponseHeaders(w, sse, continuation != nil, compacted.compactedTurns)
	if len(parsed.calls) == 0 {
		captureCompletedTurn(r, w, request, msg.Content)
	}
	responder.writeCompletion(w, sse, request.stream, request.includeUsage, request.model, msg, usage)
	g.metrics.recordToolCalls(len(msg.ToolCalls))
	if continuation != nil {
		g.metrics.continued.Add(1)
	}
	stage = "completed"
	reusable = true
}
