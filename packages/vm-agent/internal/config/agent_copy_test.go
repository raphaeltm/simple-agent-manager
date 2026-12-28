package config

import (
	"strings"
	"testing"
	"time"
)

func TestAgentCopySettings(t *testing.T) {
	t.Setenv("CONTROL_PLANE_URL", "https://api.example.com")
	t.Setenv("WORKSPACE_ID", "ws-test")
	keys := []string{"AGENT_COPY_DIR", "AGENT_COPY_PREPARE_TIMEOUT", "AGENT_COPY_INSTALL_TIMEOUT", "AGENT_COPY_MIN_FREE_BYTES"}
	load := func(values ...string) (*Config, error) {
		for i, key := range keys {
			t.Setenv(key, values[i])
		}
		return Load()
	}
	cfg, err := load("", "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.AgentCopyDir != DefaultAgentCopyDir || cfg.AgentCopyPrepareTimeout != DefaultAgentCopyPrepareTimeout ||
		cfg.AgentCopyInstallTimeout != DefaultAgentCopyInstallTimeout || cfg.AgentCopyMinFreeBytes != DefaultAgentCopyMinFreeBytes {
		t.Fatalf("unexpected defaults: %q %v %v %d", cfg.AgentCopyDir, cfg.AgentCopyPrepareTimeout, cfg.AgentCopyInstallTimeout, cfg.AgentCopyMinFreeBytes)
	}
	cfg, err = load("/data/copies", "3m", "20s", "100")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.AgentCopyDir != "/data/copies" || cfg.AgentCopyPrepareTimeout != 3*time.Minute || cfg.AgentCopyInstallTimeout != 20*time.Second || cfg.AgentCopyMinFreeBytes != 100 {
		t.Fatal("configured values ignored")
	}
	cfg, err = load("", "", "-1s", "-1")
	if err != nil {
		t.Fatal(err)
	}
	err = cfg.Validate()
	for _, key := range []string{"AGENT_COPY_INSTALL_TIMEOUT", "AGENT_COPY_MIN_FREE_BYTES"} {
		if err == nil || !strings.Contains(err.Error(), key) {
			t.Fatalf("accepted a negative %s: %v", key, err)
		}
	}
}
