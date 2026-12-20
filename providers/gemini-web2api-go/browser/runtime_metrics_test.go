package main

import (
	"testing"
	"time"
)

func TestOptionalDriverTelemetry(t *testing.T) {
	input := driverInput{BrowserTimeoutMS: 120000, IncludeMetrics: true}
	data := []byte(`{"text":"ok","sends":1,"lastSendAgeMs":0,"telemetry":{"navigations":1,"browserLaunches":1,"httpRequests":42,"encodedBytes":1234,"observedTabs":1}}`)
	got, err := decodeDriverReply(data, input)
	if err != nil || got.telemetry == nil || got.telemetry.HTTPRequests != 42 {
		t.Fatalf("valid telemetry rejected: %v", err)
	}
	var m runtimeMetrics
	m.observeBrowser(got.telemetry)
	if m.browserStarts.Load() != 1 || m.httpRequests.Load() != 42 || m.encodedBytes.Load() != 1234 || m.measuredTurns.Load() != 1 {
		t.Fatal("telemetry counters incorrect")
	}
	input.IncludeMetrics = false
	if _, err := decodeDriverReply(data, input); err == nil {
		t.Fatal("unsolicited telemetry accepted")
	}
	if _, err := decodeDriverReply([]byte(`{"text":"ok","sends":1,"lastSendAgeMs":0}`), input); err != nil {
		t.Fatal("legacy reply rejected", err)
	}
}

func TestRuntimeMetricsUseBoundedDurationAndToolCallCounters(t *testing.T) {
	var m runtimeMetrics
	m.finish("completed", 9*time.Millisecond)
	m.finish("completed", 10_500*time.Microsecond)
	m.finish("completed", 25*time.Millisecond)
	m.finish("failed", 31*time.Second)
	m.recordToolCalls(3)
	m.recordToolCalls(0)

	if m.durationMS != 31044 || m.durationBins[0] != 1 || m.durationBins[1] != 2 || m.durationBins[runtimeDurationBucketCount] != 1 {
		t.Fatalf("duration metrics incorrect: total=%d bins=%v", m.durationMS, m.durationBins)
	}
	if m.outcomes["completed"] != 3 || m.outcomes["failed"] != 1 || m.toolCallTurns.Load() != 1 || m.toolCalls.Load() != 3 {
		t.Fatalf("outcome or tool-call metrics incorrect: outcomes=%v turns=%d calls=%d", m.outcomes, m.toolCallTurns.Load(), m.toolCalls.Load())
	}
}
