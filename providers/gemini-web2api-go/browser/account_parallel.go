package main

import (
	"context"
	"net/http"
	"os"
	"sync"
	"time"
)

// One profile owner covers overlapping turns and, opt-in, a bounded idle period.
// A failed turn never leaves a warm batch behind.
type accountGroup struct {
	lease  *os.File
	driver *parallelDriver
	users  int
	idle   *time.Timer
	epoch  uint64
	dirty  bool
}

func (g *gateway) joinAccount() (*accountGroup, error) {
	g.groupMu.Lock()
	defer g.groupMu.Unlock()
	if g.groupClosing {
		return nil, errDriverBusy
	}
	if g.group != nil && g.group.users == 0 && g.group.driver != nil && !g.group.driver.reusable() {
		g.closeAccountLocked()
	}
	if g.group != nil && g.group.dirty {
		return nil, errDriverBusy
	}
	if g.group == nil {
		lease, err := g.driver.acquireAccount()
		if err != nil {
			return nil, err
		}
		g.group = &accountGroup{lease: lease}
		if cap(g.active) > 1 || g.browserIdleTTL > 0 {
			g.group.driver = &parallelDriver{}
		}
	}
	if g.group.idle != nil {
		g.group.idle.Stop()
		g.group.idle = nil
		g.group.epoch++
		g.metrics.warmReuse.Add(1)
	}
	g.group.users++
	return g.group, nil
}

// groupMu protects both the lease and expiry generation. Timer.Stop alone
// cannot exclude a callback that has already started.
func (g *gateway) leaveAccount(reusable bool) {
	g.groupMu.Lock()
	defer g.groupMu.Unlock()
	group := g.group
	group.users--
	// Preserve the legacy parallel behavior when warm reuse is disabled.
	if g.browserIdleTTL > 0 && !reusable {
		group.dirty = true
	}
	if group.users != 0 {
		return
	}
	if g.browserIdleTTL == 0 || group.dirty || g.groupClosing || group.driver == nil || !group.driver.reusable() {
		g.closeAccountLocked()
		return
	}
	group.epoch++
	epoch := group.epoch
	group.idle = time.AfterFunc(g.browserIdleTTL, func() {
		g.groupMu.Lock()
		defer g.groupMu.Unlock()
		if g.group == group && group.users == 0 && group.epoch == epoch {
			g.closeAccountLocked()
		}
	})
}

func (g *gateway) closeAccountLocked() {
	group := g.group
	if group.idle != nil {
		group.idle.Stop()
	}
	if group.driver != nil {
		group.driver.close()
	}
	group.lease.Close()
	g.group = nil
}

// A locally observed cooldown also retires any idle lease immediately.
func (g *gateway) discardIdleAccount() {
	g.groupMu.Lock()
	defer g.groupMu.Unlock()
	if g.group != nil && g.group.users == 0 {
		g.closeAccountLocked()
	}
}

func (g *gateway) shutdownAccount() {
	g.groupMu.Lock()
	defer g.groupMu.Unlock()
	g.groupClosing = true
	if g.group != nil && g.group.users == 0 {
		g.closeAccountLocked()
	}
}

// Queue only admitted turns. Release the picker after the driver confirms
// one submission and restores the mode, or after failure cleanup.
func (g *gateway) lockSubmission(r *http.Request) func() {
	select {
	case <-r.Context().Done():
		return nil
	case g.sendGate <- struct{}{}:
		return sync.OnceFunc(func() { <-g.sendGate })
	}
}

func (g *gateway) noteSend(when time.Time) {
	g.stateMu.Lock()
	defer g.stateMu.Unlock()
	if when.After(g.lastSendStart) {
		g.lastSendStart = when
	}
}

func (g *gateway) nextSend() time.Time {
	g.stateMu.Lock()
	defer g.stateMu.Unlock()
	until := g.lastSendStart.Add(g.policy.minInterval)
	if retry := g.lastErrorReply.Add(g.policy.retryDelay); g.errorReplies > 0 && retry.After(until) {
		until = retry
	}
	return until
}

func (g *gateway) waitForSend(w http.ResponseWriter, r *http.Request) bool {
	if g.refuseDuringCooldown(w) {
		return false
	}
	// A sibling may finish with an error while this turn is waiting.
	for until := g.nextSend(); ; {
		if !g.holdUntil(w, r, until) {
			return false
		}
		next := g.nextSend()
		if !next.After(until) {
			return true
		}
		until = next
	}
}

func (g *gateway) readyToDispatch(w http.ResponseWriter, ctx context.Context, reserved bool) bool {
	if err := ctx.Err(); err != nil {
		failTurnResponse(w, nil, true, browserError(err))
		return false
	}
	if reserved {
		// The pool just rechecked both account and egress under its mutex.
		return true
	}
	if g.refuseDuringCooldown(w) {
		return false
	}
	if delay := g.nextSend().Sub(g.now()); delay > 0 {
		refuseRetry(w, delay)
		writeAPIError(w, browserBusy)
		return false
	}
	return true
}

func (g *gateway) selectTurn(request submission, choice *webModeChoice, reserve bool) (string, *continuationReceipt, compactionResult, *apiError) {
	g.stateMu.Lock()
	defer g.stateMu.Unlock()
	if g.continuationPath != "" {
		g.receipts = loadContinuationCache(g.continuationPath, g.now())
	}
	selected, prior := request.selectPrompt(g.receipts, choice, g.now())
	if prior != nil && g.conversations[prior.ID] {
		return "", nil, compactionResult{}, browserBusy
	}
	prompt, receipt, compacted, problem := g.fitPrompt(request, selected, prior)
	if !reserve || problem != nil {
		return prompt, nil, compacted, problem
	}
	if prior != nil && receipt == nil && g.receipts.consume(prior.key) {
		saveContinuationCache(g.continuationPath, g.receipts, g.now())
	}
	if receipt != nil {
		// The cache slice may move or be reused by another completion.
		owned := *receipt
		g.conversations[owned.ID] = true
		receipt = &owned
	}
	return prompt, receipt, compacted, nil
}

func (g *gateway) releaseConversation(id string) {
	g.stateMu.Lock()
	delete(g.conversations, id)
	g.stateMu.Unlock()
}

func (g *gateway) recordAnswer(failed, resent bool) bool {
	g.stateMu.Lock()
	defer g.stateMu.Unlock()
	if !failed {
		g.errorReplies = 0
		return false
	}
	g.errorReplies++
	g.lastErrorReply = g.now()
	if g.errorReplies >= g.policy.limit {
		g.errorReplies = 0
		g.errorCooldownUntil = g.lastErrorReply.Add(g.policy.cooldown)
		return true
	}
	return resent
}
