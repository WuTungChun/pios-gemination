package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The existing TestMain emulates the one-shot driver. Only re-executions
// explicitly configured by parallelFixtureDriver take this path instead.
func init() {
	if mode := os.Getenv("GEMINATION_TEST_PARALLEL_DRIVER"); mode != "" && len(os.Args) == 4 && os.Args[1] == "run" {
		os.Exit(runParallelFixture(os.Args[3], mode))
	}
}

func parallelFixtureDriver(t *testing.T, mode string) browserDriver {
	t.Helper()
	dir := t.TempDir()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", dir)
	t.Setenv("XDG_STATE_HOME", filepath.Join(dir, "state"))
	t.Setenv("GEMINATION_DRIVER_BUN", self)
	t.Setenv("GEMINATION_DRIVER_PATH", filepath.Join(dir, "driver.json"))
	t.Setenv("GEMINATION_ASIDE_BIN", filepath.Join(dir, "aside"))
	t.Setenv("GEMINATION_ASIDE_PROFILE", testProfile)
	t.Setenv("GEMINATION_GOOGLE_ACCOUNT", testAccount)
	d, err := driverFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	d.env = append(d.env, "GEMINATION_TEST_PARALLEL_DRIVER="+mode, "GORACE=atexit_sleep_ms=0")
	return d
}

func runParallelFixture(path, mode string) int {
	if os.Getenv("GEMINATION_DRIVER_CONTROL") != "parallel-v1" || os.Args[2] != "--no-env-file" {
		return 1
	}
	log := func(suffix, event string) {
		file, err := os.OpenFile(path+suffix, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
		if err != nil {
			os.Exit(1)
		}
		fmt.Fprintln(file, event)
		file.Close()
	}
	log(".runs", "run")
	type message struct {
		ID      int          `json:"id"`
		Request *driverInput `json:"request"`
		Cancel  bool         `json:"cancel"`
	}
	reply := func(m message, sends int) {
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"id": m.ID, "reply": map[string]any{
			"text": m.Request.Prompt, "sends": sends, "lastSendAgeMs": 0,
		}})
	}
	dec := json.NewDecoder(os.Stdin)
	dec.DisallowUnknownFields()
	var first, second message
	for {
		var m message
		if err := dec.Decode(&m); err == io.EOF {
			return 0
		} else if err != nil || m.ID < 1 {
			return 1
		}
		if m.Cancel {
			if m.ID != first.ID || m.Request != nil {
				return 1
			}
			code := 1
			if mode == "sorry" {
				code = driverSorryExit
			}
			fmt.Printf("{\"id\":%d,\"exit\":%d}\n", m.ID, code)
			if second.ID != 0 {
				reply(second, 1)
			}
			continue
		}
		if m.Request == nil || m.Request.AllowResend {
			return 1
		}
		switch mode {
		case "wrong-id":
			reply(message{ID: m.ID + 1, Request: m.Request}, 1)
			continue
		case "missing-sent":
			reply(m, 1)
			continue
		case "overflow":
			fmt.Println(strings.Repeat("x", maxDriverOutput+256))
			continue
		case "profile":
			fmt.Printf("{\"id\":%d,\"exit\":%d}\n", m.ID, driverProfileExit)
			continue
		}
		log(".sent", "sent")
		fmt.Printf("{\"id\":%d,\"sent\":true}\n", m.ID)
		switch mode {
		case "duplicate":
			fmt.Printf("{\"id\":%d,\"sent\":true}\n", m.ID)
		case "contradiction":
			fmt.Printf("{\"id\":%d,\"exit\":%d}\n", m.ID, driverProfileExit)
		case "resend":
			reply(m, 2)
		case "serial":
			reply(m, 1)
		case "serial-sorry":
			if m.ID == 1 {
				reply(m, 1)
			} else {
				fmt.Printf("{\"id\":%d,\"exit\":%d}\n", m.ID, driverSorryExit)
			}
		case "pair", "cancel", "sorry", "eof":
			if first.ID == 0 {
				first = m
				continue
			}
			second = m
			if mode == "eof" {
				return 1
			}
			if mode == "pair" {
				reply(second, 1)
				if first.Request != nil {
					reply(first, 1)
					first.Request = nil
				}
			}
		}
	}
}

func TestParallelDriverOverlap(t *testing.T) {
	for _, mode := range []string{"pair", "cancel", "sorry", "eof"} {
		t.Run(mode, func(t *testing.T) {
			d := parallelFixtureDriver(t, mode)
			lease, err := d.acquireAccount()
			if err != nil {
				t.Fatal(err)
			}
			defer lease.Close()
			p := new(parallelDriver)
			defer p.close()
			ctx, stop := context.WithTimeout(context.Background(), 5*time.Second)
			defer stop()
			begin := func(ctx context.Context, prompt string) <-chan driverOutcome {
				sent := make(chan struct{})
				result := make(chan driverOutcome, 1)
				go func() {
					reply, err := d.run(ctx, driverInput{
						Prompt: prompt, Parallel: p, OnSent: func() { close(sent) }, AllowResend: true,
					}, lease)
					result <- driverOutcome{reply: reply, err: err}
				}()
				select {
				case <-sent:
				case <-ctx.Done():
					t.Fatal("no send acknowledgement")
				}
				return result
			}
			firstCtx, cancel := context.WithCancel(ctx)
			defer cancel()
			first := begin(firstCtx, "first request")
			second := begin(ctx, "second request")
			if mode == "cancel" || mode == "sorry" {
				cancel()
			}
			a, b := <-first, <-second
			if mode == "eof" {
				if a.err != errDriverReply || b.err != errDriverReply {
					t.Fatalf("unexpected EOF left requests pending or accepted: %v, %v", a.err, b.err)
				}
				if _, err := d.run(ctx, driverInput{Prompt: "must not restart", Parallel: p}, lease); err != errDriverReply {
					t.Fatalf("broken group accepted another request: %v", err)
				}
			} else {
				want := map[string]error{"cancel": context.Canceled, "sorry": errDriverSorry}[mode]
				if a.err != want || (want == nil && a.reply.text != "first request") || b.err != nil || b.reply.text != "second request" {
					t.Fatalf("unexpected outcomes: %+v, %+v", a, b)
				}
			}
			if runs := (testGateway{scriptPath: d.scriptPath}).runs(t); runs != 1 {
				t.Fatalf("driver ran %d times", runs)
			}
		})
	}
}

func TestParallelDriverInvalidResult(t *testing.T) {
	for mode, want := range map[string]error{
		"duplicate": errDriverReply, "missing-sent": errDriverReply, "contradiction": errDriverReply,
		"resend": errDriverReply, "wrong-id": errDriverReply, "overflow": errDriverOutputLimit, "profile": errDriverProfile,
	} {
		t.Run(mode, func(t *testing.T) {
			d := parallelFixtureDriver(t, mode)
			lease, err := d.acquireAccount()
			if err != nil {
				t.Fatal(err)
			}
			defer lease.Close()
			p := new(parallelDriver)
			defer p.close()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			reply, err := d.run(ctx, driverInput{Prompt: "private", Parallel: p}, lease)
			if !errors.Is(err, want) || reply.text != "" || strings.Contains(err.Error(), "private") {
				t.Fatalf("invalid result = %q, %v, want %v", reply.text, err, want)
			}
		})
	}
}

func TestParallelDriverEnvelope(t *testing.T) {
	for _, line := range []string{
		`{"ID":2,"sent":true}`, `{"id":1,"id":2,"sent":true}`, `{"id":3,"sent":false}`,
		`{"id":1,"exit":0}`, `{"id":1,"reply":null}`, `{"id":1,"sent":true,"exit":75}`,
		`{"id":-1,"sent":true}`, `{"id":12,"unexpected":1}`, `{"id":1,"sent":true}0`,
	} {
		if id, _ := decodeParallelEvent([]byte(line)); id != 0 {
			t.Errorf("accepted malformed envelope %q", line)
		}
	}
}
