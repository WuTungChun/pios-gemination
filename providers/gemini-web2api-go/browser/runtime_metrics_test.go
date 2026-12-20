package main

import (
	"testing"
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
