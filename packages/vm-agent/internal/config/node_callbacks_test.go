package config

import (
	"testing"
	"time"
)

func TestNodeCallbackConfiguration(t *testing.T) {
	t.Setenv("CONTROL_PLANE_URL", "https://api.example.com")
	t.Setenv("NODE_ID", "node-config")
	for _, key := range []string{"HEARTBEAT_INTERVAL", "NODE_CALLBACK_RETRY_MAX", "NODE_READY_RETRY_INITIAL", "NODE_READY_MAX_ATTEMPTS"} {
		t.Setenv(key, "")
	}
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.HeartbeatInterval != time.Minute || cfg.NodeCallbackRetryMax != 5*time.Minute || cfg.NodeReadyRetryInitial != 5*time.Second || cfg.NodeReadyMaxAttempts != 3 {
		t.Fatal("unexpected callback defaults")
	}
	t.Setenv("NODE_CALLBACK_RETRY_MAX", "2m")
	t.Setenv("NODE_READY_RETRY_INITIAL", "1s")
	t.Setenv("NODE_READY_MAX_ATTEMPTS", "2")
	cfg, err = Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.NodeCallbackRetryMax != 2*time.Minute || cfg.NodeReadyRetryInitial != time.Second || cfg.NodeReadyMaxAttempts != 2 {
		t.Fatal("callback overrides ignored")
	}
}
