package main

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	// Default client budgets align with Gemini Web's ~160k token multi-turn
	// operating envelope while keeping single-turn web paste bounded.
	defaultContextWindow       = 163_840
	defaultOutputTokens        = 16_384
	defaultMaxPromptBytes      = 512 << 10
	minConfigurablePromptBytes = 4 << 10
	maxConfigurablePromptBytes = 4 << 20
	minStreamKeepalive         = 5 * time.Millisecond
	maxStreamKeepalive         = 5 * time.Minute
	defaultBrowserTimeout      = 2 * time.Minute
	minBrowserTimeout          = 30 * time.Second
	maxBrowserTimeout          = 30 * time.Minute
	browserTimeoutEnv          = "GEMINATION_BROWSER_TIMEOUT_MS"
	browserTelemetryEnv        = "GEMINATION_BROWSER_TELEMETRY"
	browserIdleTTLEnv          = "GEMINATION_BROWSER_IDLE_TTL"
	crossTurnTabReuseEnv       = "GEMINATION_DRIVER_CROSS_TURN_CHROMIUM_TAB_REUSE"
	accountConcurrencyEnv      = "GEMINATION_MAX_CONCURRENT_PER_ACCOUNT"
	maxPromptBytesEnv          = "GEMINATION_MAX_PROMPT_BYTES"
	contextCompactionEnv       = "GEMINATION_CONTEXT_COMPACTION"
	continuationTTLEnv         = "GEMINATION_CONTINUATION_TTL"
	streamKeepaliveEnv         = "GEMINATION_STREAM_KEEPALIVE"
)

type modelLimits struct {
	contextWindow uint64
	outputTokens  uint64
}

// nativeContextBytes triggers proactive thread rollover at ~85% of the active
// context window (3.5 UTF-8 bytes/token) so native Gemini chats compact cleanly.
func (m modelLimits) nativeContextBytes() int {
	capped := min(m.contextWindow, uint64(1<<20))
	return max(256, int((capped*7*17)/40))
}

type gatewaySettings struct {
	traffic                 trafficPolicy
	limits                  modelLimits
	maxPromptBytes          int
	compactionEnabled       bool
	continuationTTL         time.Duration
	streamKeepalive         time.Duration
	browserTimeout          time.Duration
	maxConcurrentPerAccount int
	browserIdleTTL          time.Duration
	browserTelemetry        bool
	crossTurnTabReuse       bool
}

// A queued turn may wait for every earlier slot to submit or time out.
// Give each slot its own budget without extending any browser deadline.
func (s gatewaySettings) writeTimeout() time.Duration {
	const ceiling = time.Duration(1<<63 - 1)
	slots := time.Duration(max(1, s.maxConcurrentPerAccount))
	budget := s.browserTimeout + driverGracePeriod + 15*time.Second
	wait := max(s.traffic.retryDelay, s.traffic.minInterval)
	if wait > ceiling/slots-budget {
		return ceiling
	}
	return slots * (budget + wait)
}

func gatewaySettingsFromEnv() (gatewaySettings, error) {
	traffic, err := trafficPolicyFromEnv()
	if err != nil {
		return gatewaySettings{}, err
	}
	contextWindow, err := tokenLimitFromEnv("GEMINATION_CONTEXT_WINDOW", defaultContextWindow)
	if err != nil {
		return gatewaySettings{}, err
	}
	outputTokens, err := tokenLimitFromEnv("GEMINATION_MAX_OUTPUT_TOKENS", defaultOutputTokens)
	if err != nil {
		return gatewaySettings{}, err
	}
	maxPrompt, err := promptByteLimitFromEnv()
	if err != nil {
		return gatewaySettings{}, err
	}
	compaction, err := compactionFromEnv()
	if err != nil {
		return gatewaySettings{}, err
	}
	ttl, err := continuationTTLFromEnv()
	if err != nil {
		return gatewaySettings{}, err
	}
	keepalive, err := streamKeepaliveFromEnv()
	if err != nil {
		return gatewaySettings{}, err
	}
	timeout, err := browserTimeoutFromEnv()
	if err != nil {
		return gatewaySettings{}, err
	}
	// Bare gateway binaries may be paired with a legacy one-shot driver.
	// The bundled provider launcher selects two slots for its own drivers.
	concurrency := 1
	if raw := strings.TrimSpace(os.Getenv(accountConcurrencyEnv)); raw != "" {
		n, err := strconv.ParseUint(raw, 10, 8)
		if err != nil || n < 1 || n > 3 {
			return gatewaySettings{}, fmt.Errorf("%s must be an integer from 1 through 3", accountConcurrencyEnv)
		}
		concurrency = int(n)
	}
	idleTTL, err := browserIdleTTLFromEnv()
	if err != nil {
		return gatewaySettings{}, err
	}
	if idleTTL > 0 && concurrency != 1 {
		return gatewaySettings{}, errors.New(browserIdleTTLEnv + " requires one account slot")
	}
	reuseTabs, err := crossTurnTabReuseFromEnv()
	if err != nil {
		return gatewaySettings{}, err
	}
	if reuseTabs && idleTTL == 0 {
		return gatewaySettings{}, errors.New(crossTurnTabReuseEnv + " requires " + browserIdleTTLEnv)
	}
	var telemetry bool
	switch strings.TrimSpace(os.Getenv(browserTelemetryEnv)) {
	case "", "0", "off":
	case "1":
		telemetry = true
	default:
		return gatewaySettings{}, errors.New(browserTelemetryEnv + " must be 0, off, or 1")
	}
	return gatewaySettings{
		browserTelemetry:        telemetry,
		browserIdleTTL:          idleTTL,
		crossTurnTabReuse:       reuseTabs,
		maxConcurrentPerAccount: concurrency,
		traffic:                 traffic,
		limits:                  modelLimits{contextWindow: contextWindow, outputTokens: min(outputTokens, contextWindow)},
		maxPromptBytes:          maxPrompt,
		compactionEnabled:       compaction,
		continuationTTL:         ttl,
		streamKeepalive:         keepalive,
		browserTimeout:          timeout,
	}, nil
}

// Warm reuse is deliberately opt-in, bounded, and initially single-slot.
func browserIdleTTLFromEnv() (time.Duration, error) {
	value := strings.TrimSpace(os.Getenv(browserIdleTTLEnv))
	if value == "" || value == "0" || value == "off" {
		return 0, nil
	}
	d, err := time.ParseDuration(value)
	if err != nil || d < 5*time.Second || d > 5*time.Minute {
		return 0, errors.New(browserIdleTTLEnv + " must be off, 0, or a duration from 5s through 5m")
	}
	return d, nil
}

func crossTurnTabReuseFromEnv() (bool, error) {
	return crossTurnTabReuseValue(os.Getenv)
}

func crossTurnTabReuseValue(get func(string) string) (bool, error) {
	switch strings.TrimSpace(get(crossTurnTabReuseEnv)) {
	case "", "0", "off":
		return false, nil
	case "1":
		return true, nil
	default:
		return false, errors.New(crossTurnTabReuseEnv + " must be 0, off, or 1")
	}
}

func browserTimeoutFromEnv() (time.Duration, error) {
	value := strings.TrimSpace(os.Getenv(browserTimeoutEnv))
	if value == "" {
		return defaultBrowserTimeout, nil
	}
	// Bound the integer before multiplying, so large inputs cannot wrap.
	ms, err := strconv.ParseUint(value, 10, 32)
	if err != nil || ms < uint64(minBrowserTimeout.Milliseconds()) || ms > uint64(maxBrowserTimeout.Milliseconds()) {
		return 0, fmt.Errorf("%s must be a whole number from %d through %d", browserTimeoutEnv, minBrowserTimeout.Milliseconds(), maxBrowserTimeout.Milliseconds())
	}
	return time.Duration(ms) * time.Millisecond, nil
}

func tokenLimitFromEnv(name string, fallback uint64) (uint64, error) {
	value := strings.TrimSpace(os.Getenv(name))
	if value == "" {
		return fallback, nil
	}
	// All values through 2^53-1 survive JSON decoding in JavaScript clients.
	limit, err := strconv.ParseUint(value, 10, 53)
	if err != nil || limit == 0 {
		return 0, fmt.Errorf("%s must be a whole number from 1 through 9007199254740991", name)
	}
	return limit, nil
}

func promptByteLimitFromEnv() (int, error) {
	value := strings.TrimSpace(os.Getenv(maxPromptBytesEnv))
	if value == "" {
		return defaultMaxPromptBytes, nil
	}
	limit, err := strconv.Atoi(value)
	if err != nil || limit < minConfigurablePromptBytes || limit > maxConfigurablePromptBytes {
		return 0, fmt.Errorf("%s must be an integer from %d through %d", maxPromptBytesEnv, minConfigurablePromptBytes, maxConfigurablePromptBytes)
	}
	return limit, nil
}

func compactionFromEnv() (bool, error) {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(contextCompactionEnv))) {
	case "", "auto":
		return true, nil
	case "off":
		return false, nil
	default:
		return false, errors.New(contextCompactionEnv + " must be auto or off")
	}
}

func continuationTTLFromEnv() (time.Duration, error) {
	value := strings.TrimSpace(os.Getenv(continuationTTLEnv))
	if value == "" {
		return defaultContinuationTTL, nil
	}
	d, err := time.ParseDuration(value)
	if err != nil || d < 30*time.Second || d > 24*time.Hour {
		return 0, errors.New(continuationTTLEnv + " must be a duration between 30s and 24h")
	}
	return d, nil
}

func streamKeepaliveFromEnv() (time.Duration, error) {
	value := strings.TrimSpace(os.Getenv(streamKeepaliveEnv))
	// Keepalive stays off unless set: its first ping sends the 200 status, so a
	// later error can no longer carry its status code or X-Should-Retry.
	if value == "" {
		return 0, nil
	}
	switch strings.ToLower(value) {
	case "0", "off", "false", "disabled", "none":
		return 0, nil
	}
	d, err := time.ParseDuration(value)
	if err != nil {
		return 0, fmt.Errorf("%s must be off, 0, or a duration from %s through %s", streamKeepaliveEnv, minStreamKeepalive, maxStreamKeepalive)
	}
	if d == 0 {
		return 0, nil
	}
	if d < minStreamKeepalive || d > maxStreamKeepalive {
		return 0, fmt.Errorf("%s must be off, 0, or a duration from %s through %s", streamKeepaliveEnv, minStreamKeepalive, maxStreamKeepalive)
	}
	return d, nil
}
