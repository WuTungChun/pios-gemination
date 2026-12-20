package main

import (
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

func TestChromiumDriverKeepsAccountLeaseAndScopesChildEnvironment(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("XDG_STATE_HOME", dir)
	t.Setenv("GEMINATION_DRIVER_PATH", filepath.Join(dir, "driver.ts"))
	t.Setenv("GEMINATION_DRIVER_BUN", filepath.Join(dir, "bun"))
	t.Setenv("GEMINATION_GOOGLE_ACCOUNT", testAccount)
	t.Setenv("GEMINATION_BROWSER", "")
	t.Setenv("GEMINATION_ASIDE_PROFILE", testProfile)
	t.Setenv("GEMINATION_ASIDE_BIN", filepath.Join(dir, "aside"))
	aside, err := driverFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("GEMINATION_ASIDE_PROFILE", "")
	binary, profile := filepath.Join(dir, "edge"), filepath.Join(dir, "dedicated")
	t.Setenv("GEMINATION_CHROME_BIN", binary)
	t.Setenv("GEMINATION_BROWSER_PROFILE_DIR", profile)
	t.Setenv("GEMINATION_BROWSER_HEADLESS", "1")
	t.Setenv("API_KEY", "gateway-only")
	for _, kind := range []string{"edge", "ego-lite"} {
		t.Run(kind, func(t *testing.T) {
			t.Setenv("GEMINATION_BROWSER", kind)
			cdp, err := driverFromEnv()
			if kind == "ego-lite" && runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
				if err == nil || !strings.Contains(err.Error(), "only on macOS and Windows") {
					t.Fatalf("unsupported platform: got %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if cdp.accountLock != aside.accountLock {
				t.Fatal("same account must share its lease across drivers")
			}
			for _, arg := range []string{"GEMINATION_CHROME_BIN=" + binary, "GEMINATION_BROWSER_PROFILE_DIR=" + profile, "GEMINATION_BROWSER_HEADLESS=1", "GEMINATION_BROWSER=" + kind} {
				if !slices.Contains(cdp.env, arg) {
					t.Fatalf("missing child binding: %s", arg)
				}
			}
			for _, arg := range cdp.env {
				if strings.HasPrefix(arg, "GEMINATION_ASIDE_BIN=") || strings.HasPrefix(arg, "GEMINATION_ASIDE_PROFILE=") || strings.HasPrefix(arg, "API_KEY=") {
					t.Fatal("unexpected backend binding or secret in CDP driver environment")
				}
			}
		})
	}
}

func TestChromiumDriverReceivesOnlyAnExplicitUnsafeProfileLocation(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("GEMINATION_BROWSER", "chrome")
	t.Setenv("GEMINATION_CHROME_BIN", filepath.Join(dir, "chrome"))
	t.Setenv("GEMINATION_BROWSER_PROFILE_DIR", filepath.Join(dir, "dedicated"))
	t.Setenv("GEMINATION_BROWSER_HEADLESS", "0")
	t.Setenv("GEMINATION_ASIDE_PROFILE", "")
	const setting = "GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION"
	tests := []struct {
		value     string
		forwarded bool
		refused   bool
	}{{"", false, false}, {"1", true, false}, {"yes", false, true}}
	for _, test := range tests {
		t.Setenv(setting, test.value)
		env, err := driverBindingEnv()
		if (err != nil) != test.refused || slices.Contains(env, setting+"=1") != test.forwarded {
			t.Fatalf("%s=%q: driver environment %q, error %v", setting, test.value, env, err)
		}
	}
}

func TestChromiumCrossTurnTabReuseIsForwardedOnlyToChromium(t *testing.T) {
	dir := t.TempDir()
	values := map[string]string{
		"GEMINATION_GOOGLE_ACCOUNT":      testAccount,
		"GEMINATION_BROWSER":             "chromium",
		"GEMINATION_CHROME_BIN":          filepath.Join(dir, "chrome"),
		"GEMINATION_BROWSER_PROFILE_DIR": filepath.Join(dir, "dedicated"),
		"GEMINATION_BROWSER_HEADLESS":    "1",
		crossTurnTabReuseEnv:             "1",
	}
	driver, err := driverFromValues(filepath.Join(dir, "bun"), filepath.Join(dir, "driver.ts"), values)
	if err != nil || !slices.Contains(driver.env, crossTurnTabReuseEnv+"=1") {
		t.Fatalf("reuse binding not forwarded: %v %q", err, driver.env)
	}
	for _, value := range []string{"", "0", "off"} {
		values[crossTurnTabReuseEnv] = value
		driver, err := driverFromValues(filepath.Join(dir, "bun"), filepath.Join(dir, "driver.ts"), values)
		if err != nil || slices.Contains(driver.env, crossTurnTabReuseEnv+"=1") {
			t.Fatalf("%s=%q forwarded or rejected: %v %q", crossTurnTabReuseEnv, value, err, driver.env)
		}
	}
	values[crossTurnTabReuseEnv] = "yes"
	if _, err := driverFromValues(filepath.Join(dir, "bun"), filepath.Join(dir, "driver.ts"), values); err == nil {
		t.Fatal("invalid cross-turn reuse value accepted")
	}
	values[crossTurnTabReuseEnv] = "1"
	values["GEMINATION_BROWSER"] = "abkit"
	delete(values, "GEMINATION_CHROME_BIN")
	delete(values, "GEMINATION_BROWSER_PROFILE_DIR")
	delete(values, "GEMINATION_BROWSER_HEADLESS")
	values["GEMINATION_ABKIT_BIN"] = filepath.Join(dir, "ABHost")
	values["GEMINATION_ABKIT_DATA_DIR"] = filepath.Join(dir, "abkit-data")
	values["GEMINATION_ABKIT_PROFILE"] = "alpha"
	if _, err := driverFromValues(filepath.Join(dir, "bun"), filepath.Join(dir, "driver.ts"), values); err == nil {
		t.Fatal("cross-turn reuse accepted for ABKit")
	}
}
