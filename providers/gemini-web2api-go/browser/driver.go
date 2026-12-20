package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	driverGracePeriod    = 10 * time.Second
	maxConversationTurns = 128
	maxDriverOutput      = 1 << 20
	// driverTimeoutExit is the driver's exit status when Gemini did not finish
	// replying within the driver's own deadline.
	driverTimeoutExit = 124
	// driverSorryExit is the driver's exit status when Google showed its
	// unusual-traffic page instead of Gemini.
	driverSorryExit = 75
	// driverNetworkCooldownExit refuses a resend under an existing cooldown.
	driverNetworkCooldownExit = 76
	// driverModelMismatchExit is the driver's exit status when the page could
	// not check the requested web mode and sent nothing.
	driverModelMismatchExit        = 65
	driverConversationMismatchExit = 66
	driverScriptsBlockedExit       = 67
	driverLaunchExit               = 69
	driverLoginExit                = 77
	// driverProfileExit is the driver's exit status when the dedicated
	// profile failed its ownership and privacy check; no browser started.
	driverProfileExit = 78
)

var inheritedDriverEnv = [...]string{
	"PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
	"USERPROFILE", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA",
	"PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432",
	"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
	"DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS",
}

type browserDriver struct {
	bunPath     string
	accountLock string
	scriptPath  string
	env         []string
	stateScope  string
	egress      string
}

func driverFromEnv() (browserDriver, error) {
	return driverFromLookup(os.Getenv)
}

func driverFromValues(bunPath, scriptPath string, values map[string]string) (browserDriver, error) {
	return driverFromLookup(func(key string) string {
		switch key {
		case "GEMINATION_DRIVER_BUN":
			return bunPath
		case "GEMINATION_DRIVER_PATH":
			return scriptPath
		default:
			return values[key]
		}
	})
}

func driverFromLookup(get func(string) string) (browserDriver, error) {
	bunPath := strings.TrimSpace(get("GEMINATION_DRIVER_BUN"))
	scriptPath := strings.TrimSpace(get("GEMINATION_DRIVER_PATH"))
	paths := [...]struct{ name, value string }{
		{"GEMINATION_DRIVER_BUN", bunPath},
		{"GEMINATION_DRIVER_PATH", scriptPath},
	}
	for _, path := range paths {
		if !filepath.IsAbs(path.value) {
			return browserDriver{}, fmt.Errorf("%s must be an absolute path", path.name)
		}
	}
	binding, err := driverBindingValues(get)
	if err != nil {
		return browserDriver{}, err
	}
	account := strings.TrimSpace(get("GEMINATION_GOOGLE_ACCOUNT"))
	if account == "" {
		return browserDriver{}, errors.New("GEMINATION_GOOGLE_ACCOUNT is required")
	}

	reuseTabs, err := crossTurnTabReuseValue(get)
	if err != nil {
		return browserDriver{}, err
	}
	env := append(binding, "GEMINATION_GOOGLE_ACCOUNT="+account, "GEMINATION_DRIVER_CONTROL=stdin")
	if reuseTabs {
		switch get("GEMINATION_BROWSER") {
		case "chromium", "chrome", "edge", "brave":
			env = append(env, crossTurnTabReuseEnv+"=1")
		default:
			return browserDriver{}, errors.New(crossTurnTabReuseEnv + " requires a dedicated Chromium browser")
		}
	}
	if mode := get("GEMINATION_ASIDE_MODE_ID"); mode != "" {
		if !webModeID.MatchString(mode) {
			return browserDriver{}, errors.New("invalid GEMINATION_ASIDE_MODE_ID")
		}
		env = append(env, "GEMINATION_ASIDE_MODE_ID="+mode)
	}
	for _, key := range inheritedDriverEnv {
		if value, exists := os.LookupEnv(key); exists {
			env = append(env, key+"="+value)
		}
	}
	lock, err := browserAccountLockPath(account)
	if err != nil {
		return browserDriver{}, err
	}
	egress := proxyEgress(get("GEMINATION_BROWSER_PROXY_SERVER"))
	driver := browserDriver{bunPath: bunPath, scriptPath: scriptPath, env: env, accountLock: lock, egress: egress}
	if egress != "direct" {
		driver.stateScope = bindingStateScope(lock, get, egress)
	}
	return driver, nil
}

var (
	errDriverOutputLimit          = errors.New("browser driver output exceeded its limit")
	errDriverReply                = errors.New("invalid browser driver reply")
	errDriverTimeout              = fmt.Errorf("browser driver timed out: %w", context.DeadlineExceeded)
	errDriverNetworkCooldown      = errors.New("browser resend blocked by network cooldown")
	errDriverSorry                = errors.New("google showed its unusual-traffic page")
	errDriverModelMismatch        = errors.New("the browser could not check the requested web model")
	errDriverConversationMismatch = errors.New("the saved browser conversation changed")
	errDriverScriptsBlocked       = errors.New("Aside blocked page scripts")
	errDriverBusy                 = errors.New("the account is processing another request")
	errDriverLaunch               = errors.New("unable to launch the dedicated browser")
	errDriverLogin                = errors.New("the dedicated browser requires sign-in or verification")
	errDriverProfile              = errors.New("the dedicated browser profile failed its privacy check")
)

// webMode is a Gemini web mode as the account's model picker lists it. Thinking
// lists its thinking levels when the page read them: empty when it shows none,
// nil when they are unknown.
type webMode struct {
	ID       string   `json:"id"`
	Label    string   `json:"label"`
	Thinking []string `json:"thinking"`
}

// webModeChoice is the web mode a request names, at the thinking level it
// names when Thinking is set.
type webModeChoice struct {
	ID       string `json:"id"`
	Label    string `json:"label"`
	Thinking string `json:"thinking,omitempty"`
}

var webModeID = regexp.MustCompile(`^[a-f0-9]{16}$`)
var savedConversationID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

type browserConversation struct {
	ID    string `json:"id"`
	Turns int    `json:"turns"`
}

type browserContinuation struct {
	browserConversation
	ReplyHash string `json:"replyHash"`
}

type driverOutput struct {
	buffer   bytes.Buffer
	overflow bool
	cancel   context.CancelFunc
}

func (out *driverOutput) Write(data []byte) (int, error) {
	if len(data) > maxDriverOutput-out.buffer.Len() {
		out.overflow = true
		out.cancel()
		return 0, errDriverOutputLimit
	}
	return out.buffer.Write(data)
}

// driverReply is the browser driver's answer and the number of times it sent
// the prompt to Gemini: 2 when it resent the prompt in a new chat. models are
// the modes the picker listed, when the page read it.
type driverReply struct {
	text         string
	sends        int
	lastSendAge  time.Duration
	models       []webMode
	conversation *browserConversation
	telemetry    *driverTelemetry
}

// Aggregates only, optional on the wire for legacy driver compatibility.
type driverTelemetry struct {
	Navigations     uint64 `json:"navigations"`
	BrowserLaunches uint64 `json:"browserLaunches"`
	HTTPRequests    uint64 `json:"httpRequests"`
	EncodedBytes    uint64 `json:"encodedBytes"`
	ObservedTabs    uint64 `json:"observedTabs"`
}

// driverInput is one browser request. AllowResend lets the driver send the
// prompt once more in a new chat when Gemini keeps no trace of the first send.
// WebModel is the mode to check before sending; without it the page sends with
// the mode on screen, and ListModels asks it to list the picker's modes.
type driverInput struct {
	Parallel            *parallelDriver      `json:"-"`
	OnStart             func()               `json:"-"`
	OnSent              func()               `json:"-"`
	Prompt              string               `json:"prompt"`
	TurnNonce           string               `json:"turnNonce,omitempty"`
	AllowResend         bool                 `json:"allowResend"`
	MinSendIntervalMS   int64                `json:"minSendIntervalMs"`
	BrowserTimeoutMS    int64                `json:"browserTimeoutMs"`
	CooldownPath        string               `json:"cooldownPath"`
	WebModel            *webModeChoice       `json:"webModel,omitempty"`
	ListModels          bool                 `json:"listModels,omitempty"`
	IncludeConversation bool                 `json:"includeConversation,omitempty"`
	IncludeMetrics      bool                 `json:"includeMetrics,omitempty"`
	Continuation        *browserContinuation `json:"continuation,omitempty"`
}

// run sends one request through the browser driver.
func (d browserDriver) run(ctx context.Context, request driverInput, lease *os.File) (driverReply, error) {
	if request.Parallel != nil {
		return request.Parallel.run(ctx, d, request, lease)
	}
	input, err := json.Marshal(request)
	if err != nil {
		return driverReply{}, fmt.Errorf("encode driver input: %w", err)
	}

	childCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	output := driverOutput{cancel: cancel}
	cmd := exec.CommandContext(childCtx, d.bunPath, "run", "--no-env-file", d.scriptPath)
	cmd.Env = d.env
	cmd.Stdout = &output
	// Leave stderr connected to the null device. The driver may print browser data.
	cmd.WaitDelay = driverGracePeriod
	// One JSON line carries the request. Closing the pipe asks Bun to restore
	// the picker and release its tab, including on Windows. WaitDelay bounds
	// an unresponsive child after cancellation.
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return driverReply{}, err
	}
	defer stdin.Close()
	cmd.Cancel = stdin.Close
	if err := startWithAccountLock(cmd, lease); err != nil {
		return driverReply{}, err
	}
	if request.OnStart != nil {
		request.OnStart()
	}
	_, writeErr := stdin.Write(append(input, '\n'))
	if writeErr != nil {
		stdin.Close()
	}
	err = cmd.Wait()
	var exit *exec.ExitError
	switch {
	case output.overflow:
		return driverReply{}, errDriverOutputLimit
	// A confirmed refusal from Google must still establish the shared cooldown
	// if the outer deadline expires while the browser is restoring its picker.
	case errors.As(err, &exit) && exit.ExitCode() == driverSorryExit:
		return driverReply{}, errDriverSorry
	case ctx.Err() != nil:
		return driverReply{}, ctx.Err()
	case errors.As(err, &exit):
		return driverReply{}, driverExitError(exit.ExitCode(), fmt.Errorf("run browser driver: %w", err))
	case err != nil:
		return driverReply{}, fmt.Errorf("run browser driver: %w", err)
	case writeErr != nil:
		return driverReply{}, writeErr
	}

	return decodeDriverReply(output.buffer.Bytes(), request)
}

func driverExitError(code int, fallback error) error {
	switch code {
	case driverSorryExit:
		return errDriverSorry
	case driverTimeoutExit:
		return errDriverTimeout
	case driverNetworkCooldownExit:
		return errDriverNetworkCooldown
	case driverModelMismatchExit:
		return errDriverModelMismatch
	case driverConversationMismatchExit:
		return errDriverConversationMismatch
	case driverScriptsBlockedExit:
		return errDriverScriptsBlocked
	case driverLaunchExit:
		return errDriverLaunch
	case driverLoginExit:
		return errDriverLogin
	case driverProfileExit:
		return errDriverProfile
	default:
		return fallback
	}
}

func decodeDriverReply(data []byte, request driverInput) (driverReply, error) {
	var reply struct {
		Text          *string              `json:"text"`
		Sends         int                  `json:"sends"`
		LastSendAgeMS *int64               `json:"lastSendAgeMs"`
		Models        []webMode            `json:"models"`
		Conversation  *browserConversation `json:"conversation"`
		Resumable     *bool                `json:"resumable"`
		Telemetry     *driverTelemetry     `json:"telemetry"`
	}
	if !utf8.Valid(data) || strictJSON(data, &reply) != nil || reply.Text == nil || strings.TrimSpace(*reply.Text) == "" ||
		reply.Sends < 1 || reply.Sends > 2 || reply.LastSendAgeMS == nil || *reply.LastSendAgeMS < 0 ||
		*reply.LastSendAgeMS > request.BrowserTimeoutMS || (reply.Models != nil && len(reply.Models) == 0) {
		return driverReply{}, errDriverReply
	}
	if t := reply.Telemetry; t != nil && (!request.IncludeMetrics || t.Navigations > 2 || t.BrowserLaunches > 1 ||
		t.ObservedTabs > 16 || t.HTTPRequests > 1_000_000 || t.EncodedBytes > 1<<40) {
		return driverReply{}, errDriverReply
	}
	if c := reply.Conversation; c != nil {
		if !request.IncludeConversation && request.Continuation == nil ||
			!savedConversationID.MatchString(c.ID) || c.Turns < 1 || c.Turns > maxConversationTurns ||
			(request.Continuation == nil && c.Turns != 1) {
			return driverReply{}, errDriverReply
		}
	}
	if prior := request.Continuation; prior != nil {
		c := reply.Conversation
		if reply.Sends != 1 || c == nil || c.ID != prior.ID || c.Turns != prior.Turns+1 {
			return driverReply{}, errDriverConversationMismatch
		}
	}
	// A completed continuation still proves this reply even if its picker
	// could not establish a safe starting point for another native turn.
	if reply.Resumable != nil {
		if *reply.Resumable || reply.Conversation == nil || request.Continuation == nil {
			return driverReply{}, errDriverReply
		}
		reply.Conversation = nil
	}
	for _, mode := range reply.Models {
		if !webModeID.MatchString(mode.ID) || strings.TrimSpace(mode.Label) == "" {
			return driverReply{}, errDriverReply
		}
		for _, level := range mode.Thinking {
			if strings.TrimSpace(level) == "" {
				return driverReply{}, errDriverReply
			}
		}
	}
	return driverReply{text: *reply.Text, sends: reply.Sends, lastSendAge: time.Duration(*reply.LastSendAgeMS) * time.Millisecond, models: reply.Models, conversation: reply.Conversation, telemetry: reply.Telemetry}, nil
}
