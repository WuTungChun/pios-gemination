package main

import (
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

// All counters are process-local. No request content, account identifier,
// conversation ID, URL, credential or unbounded error string is retained.
type runtimeMetrics struct {
	requests      atomic.Uint64
	dispatches    atomic.Uint64
	observedSends atomic.Uint64
	driverStarts  atomic.Uint64
	warmReuse     atomic.Uint64
	continuations atomic.Uint64
	continued     atomic.Uint64
	measuredTurns atomic.Uint64
	navigations   atomic.Uint64
	browserStarts atomic.Uint64
	httpRequests  atomic.Uint64
	encodedBytes  atomic.Uint64
	observedTabs  atomic.Uint64
	mu            sync.Mutex
	outcomes      map[string]uint64
	durationMS    uint64
}

func (m *runtimeMetrics) finish(stage string, elapsed time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.outcomes == nil {
		m.outcomes = make(map[string]uint64)
	}
	m.outcomes[stage]++
	m.durationMS += uint64(elapsed.Milliseconds())
}

func (m *runtimeMetrics) observeBrowser(t *driverTelemetry) {
	if t == nil {
		return
	}
	m.measuredTurns.Add(1)
	m.navigations.Add(t.Navigations)
	m.browserStarts.Add(t.BrowserLaunches)
	m.httpRequests.Add(t.HTTPRequests)
	m.encodedBytes.Add(t.EncodedBytes)
	m.observedTabs.Add(t.ObservedTabs)
}

func (g *gateway) runtimeMetrics(w http.ResponseWriter, _ *http.Request) {
	m := &g.metrics
	m.mu.Lock()
	outcomes := make(map[string]uint64, len(m.outcomes))
	for stage, count := range m.outcomes {
		outcomes[stage] = count
	}
	durationMS := m.durationMS
	m.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{
		"schema_version":          1,
		"model_turns":             m.requests.Load(),
		"driver_dispatches":       m.dispatches.Load(),
		"observed_model_sends":    m.observedSends.Load(),
		"driver_process_starts":   m.driverStarts.Load(),
		"warm_account_reuses":     m.warmReuse.Load(),
		"measured_driver_replies": m.measuredTurns.Load(),
		"reported_navigations":    m.navigations.Load(),
		"reported_browser_starts": m.browserStarts.Load(),
		"tab_http_requests":      m.httpRequests.Load(),
		"tab_encoded_bytes":      m.encodedBytes.Load(),
		"network_observed_tabs":  m.observedTabs.Load(),
		"continuation_attempts":   m.continuations.Load(),
		"continuation_completed":  m.continued.Load(),
		"turn_duration_total_ms":  durationMS,
		"terminal_stages":         outcomes,
	})
}
