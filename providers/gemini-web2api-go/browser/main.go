package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func main() {
	port := flag.Int("port", 8083, "loopback HTTP port")
	flag.Parse()
	if flag.NArg() != 0 || *port < 1 || *port > 65535 {
		fmt.Fprintln(os.Stderr, "Usage: browser-gateway [--port <1-65535>]")
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, *port); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, port int) error {
	key := strings.TrimSpace(os.Getenv("API_KEY"))
	if key == "" {
		return errors.New("API_KEY is required")
	}
	settings, err := gatewaySettingsFromEnv()
	if err != nil {
		return err
	}
	var handler http.Handler
	switch os.Getenv("GEMINATION_POOL_BOOTSTRAP") {
	case "":
		driver, err := driverFromEnv()
		if err != nil {
			return fmt.Errorf("configure browser driver: %w", err)
		}
		if settings.browserIdleTTL > 0 {
			switch os.Getenv("GEMINATION_BROWSER") {
			case "chromium", "chrome", "edge", "brave":
			default:
				return errors.New(browserIdleTTLEnv + " requires a dedicated Chromium browser")
			}
		}
		g := newGateway(key, driver, settings, time.Now)
		defer g.shutdownAccount()
		handler = g.handler()
	case "stdin":
		if settings.browserIdleTTL > 0 {
			return errors.New(browserIdleTTLEnv + " is not supported in pool mode")
		}
		config, err := poolConfigFromStdin()
		if err != nil {
			return err
		}
		handler = newGatewayPool(key, config, settings, time.Now).handler()
	default:
		return errors.New("GEMINATION_POOL_BOOTSTRAP must be stdin or unset")
	}
	// HTTP writes must remain possible after waiting for earlier submissions.
	server := &http.Server{
		Addr:              net.JoinHostPort("127.0.0.1", strconv.Itoa(port)),
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      settings.writeTimeout(),
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    16 << 10,
		BaseContext:       func(net.Listener) context.Context { return ctx },
	}
	stopped := make(chan error, 1)
	go func() { stopped <- server.ListenAndServe() }()
	select {
	case err := <-stopped:
		if !errors.Is(err, http.ErrServerClosed) {
			return fmt.Errorf("serve browser gateway: %w", err)
		}
	case <-ctx.Done():
		drain, cancel := context.WithTimeout(context.WithoutCancel(ctx), 12*time.Second)
		defer cancel()
		if err := server.Shutdown(drain); err != nil {
			return fmt.Errorf("shut down browser gateway: %w", err)
		}
	}
	return nil
}
