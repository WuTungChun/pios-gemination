package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	errorReplyRetryDelayEnv = "GEMINATION_ERROR_REPLY_RETRY_DELAY"
	errorReplyLimitEnv      = "GEMINATION_ERROR_REPLY_LIMIT"
	errorReplyCooldownEnv   = "GEMINATION_ERROR_REPLY_COOLDOWN"
	googleSorryCooldownEnv  = "GEMINATION_GOOGLE_SORRY_COOLDOWN"
	minSendIntervalEnv      = "GEMINATION_MIN_SEND_INTERVAL"
)

// trafficPolicy bounds the Gemini Web sends of the gateway's account after
// Gemini ends turns with its own error sentence. OMP's HTTP transport sends
// one request up to 6 times while the responses allow a retry, so the gateway
// spaces those sends out and stops them at the limit.
type trafficPolicy struct {
	retryDelay time.Duration // minimum wait after an error turn before the account sends again
	limit      int           // consecutive error turns that start the cooldown
	cooldown   time.Duration // time the account sends nothing after reaching the limit
	// sorryCooldown is the time no account sends after Google showed its
	// unusual-traffic page. Google answers a whole network that way, so the
	// cooldown is recorded once under stateDir and stops every gateway, of any
	// account, that uses the same state directory.
	sorryCooldown time.Duration
	// minInterval is the least time between the starts of two Gemini sends.
	// Google judges traffic by network, so one network should run one slot,
	// and this spaces out that slot's sends.
	minInterval time.Duration
	stateDir    string
}

func trafficPolicyFromEnv() (trafficPolicy, error) {
	policy := trafficPolicy{retryDelay: 15 * time.Second, limit: 2, cooldown: 15 * time.Minute, sorryCooldown: time.Hour, minInterval: 20 * time.Second}
	if value := strings.TrimSpace(os.Getenv(errorReplyRetryDelayEnv)); value != "" {
		delay, err := time.ParseDuration(value)
		if err != nil || delay < 0 {
			return policy, errors.New(errorReplyRetryDelayEnv + " must be a duration of zero or more, such as 15s")
		}
		policy.retryDelay = delay
	}
	if value := strings.TrimSpace(os.Getenv(errorReplyLimitEnv)); value != "" {
		limit, err := strconv.Atoi(value)
		if err != nil || limit < 1 {
			return policy, errors.New(errorReplyLimitEnv + " must be a whole number of at least 1")
		}
		policy.limit = limit
	}
	if value := strings.TrimSpace(os.Getenv(errorReplyCooldownEnv)); value != "" {
		cooldown, err := time.ParseDuration(value)
		if err != nil || cooldown <= 0 {
			return policy, errors.New(errorReplyCooldownEnv + " must be a positive duration, such as 15m")
		}
		policy.cooldown = cooldown
	}
	if value := strings.TrimSpace(os.Getenv(googleSorryCooldownEnv)); value != "" {
		cooldown, err := time.ParseDuration(value)
		if err != nil || cooldown <= 0 {
			return policy, errors.New(googleSorryCooldownEnv + " must be a positive duration, such as 60m")
		}
		policy.sorryCooldown = cooldown
	}
	if value := strings.TrimSpace(os.Getenv(minSendIntervalEnv)); value != "" {
		interval, err := time.ParseDuration(value)
		if err != nil || interval < 0 {
			return policy, errors.New(minSendIntervalEnv + " must be a duration of zero or more, such as 20s")
		}
		policy.minInterval = interval
	}
	state, err := browserStateDir()
	if err != nil {
		return policy, err
	}
	policy.stateDir = state
	return policy, nil
}

// All gateways of this OS user share account locks and cooldowns in this
// directory, including services configured with XDG_STATE_HOME alone.
func browserStateDir() (string, error) {
	if state := os.Getenv("XDG_STATE_HOME"); filepath.IsAbs(state) {
		return state, nil
	}
	if home, err := os.UserHomeDir(); err == nil && filepath.IsAbs(home) {
		return filepath.Join(home, ".local", "state"), nil
	}
	return "", errors.New("XDG_STATE_HOME or the home directory must be an absolute path for browser gateway state")
}

// refuseRetry tells the client not to send the request again on its own. A
// positive wait also tells it when the account sends again.
func refuseRetry(w http.ResponseWriter, wait time.Duration) {
	if wait > 0 {
		seconds := max(1, (wait+time.Second-1)/time.Second)
		w.Header().Set("Retry-After", strconv.FormatInt(int64(seconds), 10))
	}
	w.Header().Set("X-Should-Retry", "false")
}

// googleCooldownPath is the file that records the Google cooldown of the
// network. It holds no account, because Google's page applies to every
// account sent from the same network.
func googleCooldownPath(stateDir string) string {
	return filepath.Join(stateDir, "gemination", "google-cooldown", "network")
}

type googleCooldownRecord struct {
	Until *time.Time `json:"until"`
	Code  string     `json:"code"`
}

// googleCooldown is the time left before any account may send again after
// Google's unusual-traffic page. A record that cannot be read stops sending
// for a whole cooldown, because the page may have been shown.
func (g *gateway) googleCooldown() time.Duration {
	until := g.sorryUntil
	data, err := os.ReadFile(g.sorryPath)
	switch {
	case err == nil:
		var record googleCooldownRecord
		if json.Unmarshal(data, &record) != nil || record.Until == nil {
			return g.policy.sorryCooldown
		}
		if record.Until.After(until) {
			until = *record.Until
		}
	case !errors.Is(err, fs.ErrNotExist):
		return g.policy.sorryCooldown
	}
	return until.Sub(g.now())
}

// A new unusual-traffic page starts a cooldown. A resend refused because
// another gateway already recorded a cooldown keeps that record's deadline.
func (g *gateway) refuseAfterBrowserCooldown(w http.ResponseWriter, sse sseStreamWriter, err error) bool {
	var wait time.Duration
	switch {
	case errors.Is(err, errDriverSorry):
		g.stateMu.Lock()
		wait = g.recordGoogleSorry()
		g.stateMu.Unlock()
	case errors.Is(err, errDriverNetworkCooldown):
		g.stateMu.Lock()
		wait = g.googleCooldown()
		g.stateMu.Unlock()
	default:
		return false
	}
	if !sseStarted(sse) {
		refuseRetry(w, wait)
	}
	failTurnResponse(w, sse, false, googleSorryCooldown)
	return true
}

// recordGoogleSorry starts the network's Google cooldown and returns its
// length. The gateway keeps the cooldown in memory as well, so a record it
// cannot write still stops this gateway.
func (g *gateway) recordGoogleSorry() time.Duration {
	g.sorryUntil = g.now().Add(g.policy.sorryCooldown)
	until := g.sorryUntil.UTC()
	if err := writeGoogleCooldown(g.sorryPath, googleCooldownRecord{Until: &until, Code: "google_sorry"}); err != nil {
		slog.Warn("The Google cooldown was not recorded for other gateways", "error", err)
	}
	return g.policy.sorryCooldown
}

func writeGoogleCooldown(path string, record googleCooldownRecord) error {
	data, err := json.Marshal(record)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(path), ".cooldown-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if _, err := file.Write(data); err != nil {
		file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return renameWithRetry(file.Name(), path)
}

var googleSorryCooldown = &apiError{http.StatusTooManyRequests, "rate_limit_error", "google_sorry_cooldown", "Google reported unusual traffic from this network; no account sends until the cooldown ends."}

// refuseDuringCooldown answers 429 without reaching Gemini while the network
// or the account cools down.
func (g *gateway) refuseDuringCooldown(w http.ResponseWriter) bool {
	g.stateMu.Lock()
	googleWait, accountWait := g.googleCooldown(), g.errorCooldownUntil.Sub(g.now())
	g.stateMu.Unlock()
	if wait := googleWait; wait > 0 {
		g.discardIdleAccount()
		refuseRetry(w, wait)
		writeAPIError(w, googleSorryCooldown)
		return true
	}
	if wait := accountWait; wait > 0 {
		g.discardIdleAccount()
		refuseRetry(w, wait)
		writeAPIError(w, &apiError{http.StatusTooManyRequests, "rate_limit_error", "gemini_error_cooldown", "Gemini ended consecutive turns with an error message; the account is cooling down."})
		return true
	}
	return false
}

// holdUntil keeps the request from Gemini until the time until. It reports
// false when the client went away or a cooldown began meanwhile, because
// another gateway on this machine may have met Google's page.
func (g *gateway) holdUntil(w http.ResponseWriter, r *http.Request, until time.Time) bool {
	if err := r.Context().Err(); err != nil {
		failTurnResponse(w, nil, true, browserError(err))
		return false
	}
	wait := until.Sub(g.now())
	if wait <= 0 {
		return true
	}
	select {
	case <-time.After(wait):
	case <-r.Context().Done():
		failTurnResponse(w, nil, true, browserError(r.Context().Err()))
		return false
	}
	return !g.refuseDuringCooldown(w)
}
