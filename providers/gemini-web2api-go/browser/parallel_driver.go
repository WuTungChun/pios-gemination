package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
	"time"
	"unicode/utf8"
)

// A parallelDriver owns exactly one process during a gateway's account lease.
// A broken transport permanently fails this group. Retrying a request after
// losing the driver's acknowledgement could send a prompt twice.
type parallelDriver struct {
	mu      sync.Mutex
	cmd     *exec.Cmd
	stdout  io.ReadCloser
	writes  chan []byte
	done    chan struct{}
	failure error
	nextID  uint64
	pending map[uint64]*parallelTurn
}

type parallelTurn struct {
	sent   bool
	events chan parallelEvent // at most one send acknowledgement and one result
}

type parallelEvent struct {
	sent  bool
	reply json.RawMessage
	err   error
}

// start runs under mu. No individual HTTP request owns the child's lifetime.
func (p *parallelDriver) start(d browserDriver, lease *os.File) error {
	cmd := exec.Command(d.bunPath, "run", "--no-env-file", d.scriptPath)
	// os/exec keeps the last occurrence. Do not mutate the legacy environment.
	cmd.Env = append(d.env[:len(d.env):len(d.env)], "GEMINATION_DRIVER_CONTROL=parallel-v1")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return errDriverLaunch
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stdin.Close()
		return errDriverLaunch
	}
	if err := startWithAccountLock(cmd, lease); err != nil {
		stdin.Close()
		stdout.Close()
		return errDriverLaunch
	}
	p.cmd, p.stdout = cmd, stdout
	p.done = make(chan struct{})
	p.pending = make(map[uint64]*parallelTurn)
	// Each active tab can enqueue one request and one cancellation. Keep the
	// reader and HTTP deadlines independent even if the child stops reading.
	p.writes = make(chan []byte, 2*3)
	go func() {
		defer stdin.Close()
		for line := range p.writes {
			if _, err := stdin.Write(line); err != nil {
				p.fail(errDriverReply)
				return
			}
		}
	}()
	go func() {
		p.fail(p.read())
		_ = cmd.Wait() // only after the stdout reader has stopped
		close(p.done)
	}()
	return nil
}

func (p *parallelDriver) submit(ctx context.Context, d browserDriver, input driverInput, lease *os.File) (uint64, *parallelTurn, error) {
	input.AllowResend = false
	data, err := json.Marshal(input)
	// JSON may escape a single byte as six bytes. Leave room for metadata.
	if err != nil || len(data) > 6*maxConfigurablePromptBytes+(64<<10) {
		return 0, nil, errDriverReply
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return 0, nil, err
	}
	if p.failure != nil {
		return 0, nil, p.failure
	}
	if p.cmd == nil {
		if err := p.start(d, lease); err != nil {
			p.failure = err
			return 0, nil, err
		}
		if input.OnStart != nil {
			input.OnStart()
		}
	}
	p.nextID++
	id := p.nextID
	turn := &parallelTurn{events: make(chan parallelEvent, 2)}
	line := append(fmt.Appendf(nil, `{"id":%d,"request":`, id), data...)
	line = append(line, '}', '\n')
	select {
	case p.writes <- line:
		p.pending[id] = turn
		return id, turn, nil
	default:
		return 0, nil, errDriverBusy
	}
}

func (p *parallelDriver) cancel(id uint64, force bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	// A terminal frame may already be waiting in events when the deadline
	// fires. Never tear down a sibling for an already-cleaned-up turn.
	if p.pending[id] == nil {
		return
	}
	if !force {
		select {
		case p.writes <- fmt.Appendf(nil, "{\"id\":%d,\"cancel\":true}\n", id):
			return
		default:
		}
	}
	p.stopLocked(errDriverReply)
	p.kill()
}

func (p *parallelDriver) run(ctx context.Context, d browserDriver, input driverInput, lease *os.File) (driverReply, error) {
	id, turn, err := p.submit(ctx, d, input, lease)
	if err != nil {
		return driverReply{}, err
	}
	cancelled := ctx.Done()
	var grace <-chan time.Time
	for {
		select {
		case <-cancelled:
			// Wait for tab cleanup. In particular a Google refusal must
			// still trigger the account cooldown after an HTTP disconnect.
			p.cancel(id, false)
			cancelled = nil
			grace = time.After(driverGracePeriod)
		case <-grace:
			p.cancel(id, true)
			grace = nil
		case event := <-turn.events:
			if event.sent {
				if input.OnSent != nil {
					input.OnSent()
				}
				continue
			}
			if ctx.Err() != nil && event.err != errDriverSorry && event.err != errDriverOutputLimit {
				return driverReply{}, ctx.Err()
			}
			if event.err != nil {
				return driverReply{}, event.err
			}
			reply, err := decodeDriverReply(event.reply, input)
			if err == nil && reply.sends != 1 {
				return driverReply{}, errDriverReply
			}
			return reply, err
		}
	}
}

func (p *parallelDriver) read() error {
	// Bound each JSON line separately and reject unterminated frames on EOF.
	reader := bufio.NewReaderSize(p.stdout, maxDriverOutput+128)
	for {
		line, err := reader.ReadSlice('\n')
		if errors.Is(err, bufio.ErrBufferFull) {
			return errDriverOutputLimit
		}
		if err != nil {
			return errDriverReply
		}
		id, event := decodeParallelEvent(line)
		if len(event.reply) > maxDriverOutput {
			return errDriverOutputLimit
		}
		if id == 0 || !p.deliver(id, event) {
			return errDriverReply
		}
	}
}

// Require exactly two fields with exact names. Ordinary struct unmarshaling
// silently accepts duplicate or case-folded IDs, risking cross-turn delivery.
func decodeParallelEvent(line []byte) (uint64, parallelEvent) {
	var id uint64
	var event parallelEvent
	dec := json.NewDecoder(bytes.NewReader(line))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') || !utf8.Valid(line) {
		return 0, parallelEvent{}
	}
	for i := 0; i < 2; i++ {
		key, _ := dec.Token()
		switch key {
		case "id":
			if dec.Decode(&id) != nil || id == 0 {
				return 0, parallelEvent{}
			}
		case "sent":
			if dec.Decode(&event.sent) != nil || !event.sent {
				return 0, parallelEvent{}
			}
		case "reply":
			if dec.Decode(&event.reply) != nil || !present(event.reply) {
				return 0, parallelEvent{}
			}
		case "exit":
			var code int
			if dec.Decode(&code) != nil || code < 1 || code > 255 {
				return 0, parallelEvent{}
			}
			event.err = driverExitError(code, errDriverReply)
		default:
			return 0, parallelEvent{}
		}
	}
	if tok, err := dec.Token(); err != nil || tok != json.Delim('}') || dec.Decode(new(json.RawMessage)) != io.EOF ||
		(!event.sent && event.err == nil && event.reply == nil) {
		return 0, parallelEvent{}
	}
	return id, event
}

func (p *parallelDriver) deliver(id uint64, event parallelEvent) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	turn := p.pending[id]
	if turn == nil || (event.sent && turn.sent) || (event.reply != nil && !turn.sent) {
		return false
	}
	if event.sent {
		turn.sent = true
	} else {
		// Never report a proven no-send after a confirmed send. That could
		// cause the pool or idempotency journal to allow a second attempt.
		if turn.sent && (event.err == errDriverLaunch || event.err == errDriverProfile || event.err == errDriverModelMismatch) {
			return false
		}
		delete(p.pending, id)
	}
	turn.events <- event
	return true
}

func (p *parallelDriver) stopLocked(err error) {
	p.failure = err
	for id, turn := range p.pending {
		turn.events <- parallelEvent{err: err}
		delete(p.pending, id)
	}
	if p.writes != nil {
		close(p.writes)
	}
}

func (p *parallelDriver) kill() {
	_ = p.cmd.Process.Kill()
	_ = p.stdout.Close()
}

func (p *parallelDriver) fail(err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.failure == nil {
		p.stopLocked(err)
		p.kill()
	}
}

func (p *parallelDriver) reusable() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.cmd != nil && p.failure == nil && len(p.pending) == 0
}

// The gateway releases its account lease only after the final tab finishes
// and the child has exited. Closing stdin requests normal browser cleanup.
func (p *parallelDriver) close() {
	p.mu.Lock()
	if p.failure == nil {
		p.stopLocked(errDriverReply)
	}
	done := p.done
	p.mu.Unlock()
	if done != nil {
		timer := time.AfterFunc(driverGracePeriod, p.kill)
		<-done
		timer.Stop()
	}
}
