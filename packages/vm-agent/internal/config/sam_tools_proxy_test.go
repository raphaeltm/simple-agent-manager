package config

import (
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
