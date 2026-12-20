package main

import (
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

const runtimeDurationBucketCount = 10

var runtimeDurationBoundsMS = [runtimeDurationBucketCount]uint64{10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000}
var runtimeDurationBucketNames = [runtimeDurationBucketCount + 1]string{
	"0_to_10ms", "over_10_to_50ms", "over_50_to_100ms", "over_100_to_250ms",
	"over_250_to_500ms", "over_500_to_1000ms", "over_1000_to_2500ms",
	"over_2500_to_5000ms", "over_5000_to_10000ms", "over_10000_to_30000ms", "over_30000ms",
}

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
	toolCallTurns atomic.Uint64
	toolCalls     atomic.Uint64
	mu            sync.Mutex
	outcomes      map[string]uint64
	durationMS    uint64
	durationBins  [runtimeDurationBucketCount + 1]uint64
}

func (m *runtimeMetrics) finish(stage string, elapsed time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.outcomes == nil {
		m.outcomes = make(map[string]uint64)
	}
	m.outcomes[stage]++
	if elapsed < 0 {
		elapsed = 0
	}
	millis := uint64(elapsed.Milliseconds())
	m.durationMS += millis
	for i, bound := range runtimeDurationBoundsMS {
		if elapsed <= time.Duration(bound)*time.Millisecond {
			m.durationBins[i]++
			return
		}
	}
	m.durationBins[runtimeDurationBucketCount]++
}

// Counts tool calls placed in a response, not whether the client executed them.
func (m *runtimeMetrics) recordToolCalls(count int) {
	if count <= 0 {
		return
	}
	m.toolCallTurns.Add(1)
	m.toolCalls.Add(uint64(count))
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
	durationBins := m.durationBins
	m.mu.Unlock()
	durationHistogram := make(map[string]uint64, len(runtimeDurationBucketNames))
	for i, name := range runtimeDurationBucketNames {
		durationHistogram[name] = durationBins[i]
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"schema_version":             1,
		"model_turns":                m.requests.Load(),
		"driver_dispatches":          m.dispatches.Load(),
		"observed_model_sends":       m.observedSends.Load(),
		"driver_process_starts":      m.driverStarts.Load(),
		"warm_account_reuses":        m.warmReuse.Load(),
		"measured_driver_replies":    m.measuredTurns.Load(),
		"reported_navigations":       m.navigations.Load(),
		"reported_browser_starts":    m.browserStarts.Load(),
		"tab_http_requests":          m.httpRequests.Load(),
		"tab_encoded_bytes":          m.encodedBytes.Load(),
		"network_observed_tabs":      m.observedTabs.Load(),
		"tool_call_turns":            m.toolCallTurns.Load(),
		"client_tool_calls_in_reply": m.toolCalls.Load(),
		"continuation_attempts":      m.continuations.Load(),
		"continuation_completed":     m.continued.Load(),
		"turn_duration_total_ms":     durationMS,
		"turn_duration_histogram_ms": durationHistogram,
		"terminal_stages":            outcomes,
	})
}
