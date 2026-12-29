package config

import (
	"os"
	"testing"
	"time"
)

func TestLoadSamToolsProxyTunables(t *testing.T) {
	t.Setenv("CONTROL_PLANE_URL", "https://api.example.com")
	t.Setenv("WORKSPACE_ID", "test-workspace")
	for _, tc := range []struct {
		name                  string
		inspect, idle         string
		wantInspect, wantIdle time.Duration
	}{
		{"defaults", "", "", DefaultSamToolsProxyInspectTimeout, DefaultSamToolsProxyIdleTimeout},
		{"overrides", "40s", "5m", 40 * time.Second, 5 * time.Minute},
		{"non-positive falls back", "0s", "-1s", DefaultSamToolsProxyInspectTimeout, DefaultSamToolsProxyIdleTimeout},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("SAM_TOOLS_PROXY_INSPECT_TIMEOUT", tc.inspect)
			t.Setenv("SAM_TOOLS_PROXY_IDLE_TIMEOUT", tc.idle)
			cfg, err := Load()
			if err != nil {
				t.Fatalf("Load(): %v", err)
			}
			if cfg.SamToolsProxyInspectTimeout != tc.wantInspect || cfg.SamToolsProxyIdleTimeout != tc.wantIdle {
				t.Fatalf("inspect %v idle %v, want %v %v", cfg.SamToolsProxyInspectTimeout, cfg.SamToolsProxyIdleTimeout, tc.wantInspect, tc.wantIdle)
			}
		})
	}
}

// Both local routes are on unless switched off, each by its own variable only: a default that
// flipped to off would silently hand every coding agent its credential again.
func TestLoadLocalRouteSwitches(t *testing.T) {
	t.Setenv("CONTROL_PLANE_URL", "https://api.example.com")
	t.Setenv("WORKSPACE_ID", "test-workspace")
	switches := map[string]func(*Config) bool{
		"SAM_TOOLS_PROXY_ENABLED":    func(c *Config) bool { return c.SamToolsProxyEnabled },
		"SAM_AI_PROXY_LOCAL_ENABLED": func(c *Config) bool { return c.SamAIProxyLocalEnabled },
	}
	// Clear both, so a value inherited from the caller's environment cannot decide the other switch.
	for name := range switches {
		t.Setenv(name, "")
		os.Unsetenv(name)
	}
	for name, enabled := range switches {
		t.Run(name, func(t *testing.T) { testLocalRouteSwitch(t, name, enabled, switches) })
	}
}

func testLocalRouteSwitch(t *testing.T, variable string, enabled func(*Config) bool, all map[string]func(*Config) bool) {
	for _, tc := range []struct {
		name, value string
		unset       bool
		want        bool
	}{
		{name: "unset", unset: true, want: true},
		{name: "false", value: "false", want: false},
		{name: "true", value: "true", want: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv(variable, tc.value)
			if tc.unset {
				os.Unsetenv(variable)
			}
			cfg, err := Load()
			if err != nil {
				t.Fatalf("Load(): %v", err)
			}
			for name, get := range all {
				want := name != variable || tc.want
				if get(cfg) != want {
					t.Fatalf("with %s=%q: %s enabled = %v, want %v", variable, tc.value, name, get(cfg), want)
				}
			}
		})
	}
}
