package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func TestBrowserIdleTTLBounds(t *testing.T) {
	t.Setenv(accountConcurrencyEnv, "1")
	for _, value := range []string{"", "off", "0", "5s", "5m", "1s", "6m", "-1s", "invalid"} {
		t.Setenv(browserIdleTTLEnv, value)
		s, err := gatewaySettingsFromEnv()
		want, valid := map[string]time.Duration{"": 0, "off": 0, "0": 0, "5s": 5 * time.Second, "5m": 5 * time.Minute}[value]
		if valid && (err != nil || s.browserIdleTTL != want) || !valid && err == nil {
			t.Fatalf("idle TTL %q: got %v, %v", value, s.browserIdleTTL, err)
		}
	}
	t.Setenv(browserIdleTTLEnv, "30s")
	t.Setenv(accountConcurrencyEnv, "2")
	if _, err := gatewaySettingsFromEnv(); err == nil {
		t.Fatal("warm reuse accepted with multiple slots")
	}
}

func warmGateway(t *testing.T, mode string) (*gateway, browserDriver) {
	t.Helper()
	d := parallelFixtureDriver(t, mode)
	t.Setenv(accountConcurrencyEnv, "1")
	t.Setenv(browserIdleTTLEnv, "30s")
	t.Setenv(minSendIntervalEnv, "0s")
	s, err := gatewaySettingsFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	g := newGateway(testAPIKey, d, s, time.Now)
	t.Cleanup(g.shutdownAccount)
	return g, d
}

func TestWarmAccountReusesDriverAndReleasesLease(t *testing.T) {
	g, d := warmGateway(t, "serial")
	h := g.handler()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	for i, prompt := range []string{"first-private", "second-private", "third-private"} {
		key := []string{"warm-one", "warm-two", "warm-three"}[i]
		if w := parallelHTTP(ctx, h, key, prompt); w.Code != http.StatusOK {
			t.Fatalf("turn failed: %d %s", w.Code, w.Body)
		}
	}
	if w := parallelHTTP(ctx, h, "warm-one", "first-private"); w.Code != 200 || w.Header().Get("X-Gemination-Idempotency") != "replayed" {
		t.Fatalf("warm keyed replay failed: %d %s", w.Code, w.Body)
	}
	if lock, err := d.acquireAccount(); !errors.Is(err, errDriverBusy) {
		if lock != nil {
			lock.Close()
		}
		t.Fatalf("warm batch lost exclusive account lease: %v", err)
	}
	runs, err := os.ReadFile(d.scriptPath + ".runs")
	if err != nil || strings.Count(string(runs), "run") != 1 {
		t.Fatalf("expected one driver process for three turns: %q, %v", runs, err)
	}
	req := httptest.NewRequest("GET", "/v1/runtime-metrics", nil)
	unauthorized := httptest.NewRecorder()
	h.ServeHTTP(unauthorized, req)
	if unauthorized.Code != http.StatusUnauthorized {
		t.Fatal("runtime metrics are not authorized")
	}
	req.Header.Set("Authorization", "Bearer "+testAPIKey)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	var m map[string]any
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &m) != nil || m["driver_process_starts"] != float64(1) ||
		m["warm_account_reuses"] != float64(2) || m["observed_model_sends"] != float64(3) ||
		m["model_turns"] != float64(3) || m["tool_call_turns"] != float64(0) || m["client_tool_calls_in_reply"] != float64(0) ||
		strings.Contains(w.Body.String(), "private") {
		t.Fatalf("invalid metrics: %d %s", w.Code, w.Body)
	}
	histogram, ok := m["turn_duration_histogram_ms"].(map[string]any)
	if !ok || len(histogram) != runtimeDurationBucketCount+1 {
		t.Fatalf("duration histogram missing: %d %s", w.Code, w.Body)
	}
	var measured uint64
	for _, count := range histogram {
		measured += uint64(count.(float64))
	}
	if measured != 3 {
		t.Fatalf("duration histogram did not count all completed turns: %d %s", measured, w.Body)
	}
	g.shutdownAccount()
	lease, err := d.acquireAccount()
	if err != nil {
		t.Fatal("shutdown retained account lease", err)
	}
	lease.Close()
}

func TestWarmAccountRetiresOnGoogleRefusal(t *testing.T) {
	g, d := warmGateway(t, "serial-sorry")
	h := g.handler()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if w := parallelHTTP(ctx, h, "", "first"); w.Code != 200 {
		t.Fatalf("first: %d %s", w.Code, w.Body)
	}
	for _, prompt := range []string{"refusal", "must-not-send"} {
		w := parallelHTTP(ctx, h, "", prompt)
		if w.Code != 429 || !strings.Contains(w.Body.String(), "google_sorry_cooldown") {
			t.Fatalf("cooldown missing: %d %s", w.Code, w.Body)
		}
	}
	sent, err := os.ReadFile(d.scriptPath + ".sent")
	if err != nil || strings.Count(string(sent), "sent") != 2 {
		t.Fatalf("cooldown allowed extra sends: %q, %v", sent, err)
	}
	g.groupMu.Lock()
	group := g.group
	g.groupMu.Unlock()
	if group != nil {
		t.Fatal("refused warm group retained")
	}
}

func TestWarmAccountIdleExpiry(t *testing.T) {
	g, d := warmGateway(t, "serial")
	// Test the timer without holding a live browser or sleeping for 30 seconds.
	g.browserIdleTTL = 20 * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if w := parallelHTTP(ctx, g.handler(), "", "idle-expiry"); w.Code != 200 {
		t.Fatalf("turn: %d %s", w.Code, w.Body)
	}
	awaitParallelState(t, ctx, func() bool {
		g.groupMu.Lock()
		defer g.groupMu.Unlock()
		return g.group == nil
	})
	lease, err := d.acquireAccount()
	if err != nil {
		t.Fatal("idle expiry retained account lease", err)
	}
	lease.Close()
}

func TestSequentialColdDriverStarts(t *testing.T) {
	d := parallelFixtureDriver(t, "serial")
	t.Setenv(accountConcurrencyEnv, "2")
	t.Setenv(browserIdleTTLEnv, "off")
	t.Setenv(minSendIntervalEnv, "0s")
	s, err := gatewaySettingsFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	g := newGateway(testAPIKey, d, s, time.Now)
	t.Cleanup(g.shutdownAccount)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	for _, prompt := range []string{"first", "second", "third"} {
		if w := parallelHTTP(ctx, g.handler(), "", prompt); w.Code != 200 {
			t.Fatalf("cold turn: %d %s", w.Code, w.Body)
		}
	}
	if g.metrics.driverStarts.Load() != 3 || g.metrics.warmReuse.Load() != 0 {
		t.Fatal("cold mode unexpectedly reused a browser driver")
	}
}

func TestWarmAccountFixtureSoak(t *testing.T) {
	g, _ := warmGateway(t, "serial")
	h := g.handler()
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	for i := 0; i < 50; i++ {
		if w := parallelHTTP(ctx, h, "", "fixture soak"); w.Code != 200 {
			t.Fatalf("turn %d: %d %s", i, w.Code, w.Body)
		}
	}
	if g.metrics.driverStarts.Load() != 1 || g.metrics.observedSends.Load() != 50 || g.metrics.warmReuse.Load() != 49 {
		t.Fatal("fixture soak did not retain exactly one process")
	}
}

// Compares identical sequential fixture workloads with the warm setting off
// and on. The fixture measures process-start overhead, not Chromium or Google.
func BenchmarkSequentialAccountLifecycle(b *testing.B) {
	const turns = 12
	for _, mode := range []struct{ name, slots, idleTTL string }{{"cold_parallel", "2", "off"}, {"warm_single_slot", "1", "30s"}} {
		b.Run(mode.name, func(b *testing.B) {
			// Both cases use the same persistent-driver fixture protocol. The
			// cold comparator has idle reuse disabled; its two configured slots
			// are not exercised concurrently by this sequential workload.
			b.Setenv(accountConcurrencyEnv, mode.slots)
			b.Setenv(browserIdleTTLEnv, mode.idleTTL)
			b.Setenv(minSendIntervalEnv, "0s")
			d := parallelFixtureDriver(b, "serial")
			settings, err := gatewaySettingsFromEnv()
			if err != nil {
				b.Fatal(err)
			}
			var starts, reuses uint64
			b.ReportAllocs()
			b.ResetTimer()
			b.StopTimer()
			for i := 0; i < b.N; i++ {
				g := newGateway(testAPIKey, d, settings, time.Now)
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				b.StartTimer()
				var failure string
				for turn := 0; turn < turns; turn++ {
					if w := parallelHTTP(ctx, g.handler(), "", "fixture benchmark"); w.Code != http.StatusOK {
						failure = fmt.Sprintf("turn %d failed: %d %s", turn, w.Code, w.Body)
						break
					}
				}
				b.StopTimer()
				starts += g.metrics.driverStarts.Load()
				reuses += g.metrics.warmReuse.Load()
				g.shutdownAccount()
				cancel()
				if failure != "" {
					b.Fatal(failure)
				}
			}
			denominator := float64(b.N * turns)
			b.ReportMetric(float64(starts)/denominator, "driver-starts/turn")
			b.ReportMetric(float64(reuses)/denominator, "warm-reuses/turn")
		})
	}
}

func TestCrossTurnTabReuseRequiresWarmSingleSlot(t *testing.T) {
	t.Setenv(accountConcurrencyEnv, "1")
	t.Setenv(browserIdleTTLEnv, "off")
	for _, value := range []string{"", "0", "off"} {
		t.Setenv(crossTurnTabReuseEnv, value)
		s, err := gatewaySettingsFromEnv()
		if err != nil || s.crossTurnTabReuse {
			t.Fatalf("%s=%q: got %v, %v", crossTurnTabReuseEnv, value, s.crossTurnTabReuse, err)
		}
	}
	t.Setenv(crossTurnTabReuseEnv, "1")
	if _, err := gatewaySettingsFromEnv(); err == nil || !strings.Contains(err.Error(), browserIdleTTLEnv) {
		t.Fatalf("reuse accepted without warm idle TTL: %v", err)
	}
	t.Setenv(browserIdleTTLEnv, "30s")
	if s, err := gatewaySettingsFromEnv(); err != nil || !s.crossTurnTabReuse {
		t.Fatalf("warm single-slot reuse rejected: %v", err)
	}
	t.Setenv(accountConcurrencyEnv, "2")
	if _, err := gatewaySettingsFromEnv(); err == nil {
		t.Fatal("warm reuse accepted with multiple slots")
	}
	t.Setenv(accountConcurrencyEnv, "1")
	t.Setenv(crossTurnTabReuseEnv, "yes")
	if _, err := gatewaySettingsFromEnv(); err == nil {
		t.Fatal("invalid cross-turn reuse setting accepted")
	}
}
