package config

import (
	"testing"
	"time"
)

func TestRuntimeAssetsRetryConfig(t *testing.T) {
	t.Setenv("CONTROL_PLANE_URL", "https://api.example.com")
	t.Setenv("NODE_ID", "node-test")
	for _, tc := range []struct {
		name, value string
		want        RuntimeAssetsRetryConfig
	}{
		{"defaults", "", RuntimeAssetsRetryConfig{15 * time.Second, 5 * time.Second, 3, 500 * time.Millisecond}},
		{"overrides", "override", RuntimeAssetsRetryConfig{time.Minute, 2 * time.Second, 10, 20 * time.Millisecond}},
		{"invalid", "-1", RuntimeAssetsRetryConfig{15 * time.Second, 5 * time.Second, 3, 500 * time.Millisecond}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, name := range []string{"RUNTIME_ASSETS_TIMEOUT", "RUNTIME_ASSETS_ATTEMPT_TIMEOUT", "RUNTIME_ASSETS_MAX_ATTEMPTS", "RUNTIME_ASSETS_RETRY_DELAY"} {
				t.Setenv(name, tc.value)
			}
			if tc.value == "override" {
				t.Setenv("RUNTIME_ASSETS_TIMEOUT", "1m")
				t.Setenv("RUNTIME_ASSETS_ATTEMPT_TIMEOUT", "2s")
				t.Setenv("RUNTIME_ASSETS_MAX_ATTEMPTS", "10")
				t.Setenv("RUNTIME_ASSETS_RETRY_DELAY", "20ms")
			}
			cfg, err := Load()
			if err != nil {
				t.Fatal(err)
			}
			if cfg.RuntimeAssetsRetry != tc.want {
				t.Fatalf("got %+v want %+v", cfg.RuntimeAssetsRetry, tc.want)
			}
		})
	}
}
