package acp

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// A fresh process in an existing VM must use the live project overlay, not the
// bootstrap snapshot. Drive prepareAgentStartup, then inspect an actual child.
func TestProjectEnvRemovalAtNextAgentStartup(t *testing.T) {
	dir := t.TempDir()
	docker := `#!/bin/sh
case "$4" in
 /etc/sam/env) printf '%s\n' 'export SAM_WORKSPACE_ID="test-workspace"' ;;
 /etc/sam/project-env) printf '%s\n' 'export REMOVED_SETTING="bootstrap-value"' 'export CURRENT_SETTING="old-value"' ;;
esac
`
	if err := os.WriteFile(filepath.Join(dir, "docker"), []byte(docker), 0o755); err != nil {
		t.Fatal(err)
	}
	dockerPath := filepath.Join(dir, "docker")
	cases := []struct {
		name            string
		live            bool
		current         string
		retainsRemoved  bool
		pointerLauncher bool
	}{
		{"legacy-without-provider", false, "old-value", true, false},
		{"live-overlay", true, "current-value", false, false},
		{"live-overlay-pointer-launcher", true, "current-value", false, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env, fetched := projectEnvStartupChild(t, tc.live, dockerPath, tc.pointerLauncher)
			if !strings.Contains(env, "SAM_WORKSPACE_ID=test-workspace\n") {
				t.Fatal("platform environment was lost")
			}
			if fetched != tc.live {
				t.Fatal("live provider invocation did not match startup mode")
			}
			if !strings.Contains(env, "CURRENT_SETTING="+tc.current+"\n") {
				t.Fatal("current setting did not match startup mode")
			}
			if strings.Contains(env, "REMOVED_SETTING=") != tc.retainsRemoved {
				t.Fatal("removed setting did not match startup mode")
			}
		})
	}
}

func projectEnvStartupChild(t *testing.T, live bool, dockerPath string, pointerLauncher bool) (string, bool) {
	t.Helper()
	cfg := SessionHostConfig{GatewayConfig: GatewayConfig{
		SessionID: "test-session", WorkspaceID: "test-workspace", ContainerWorkDir: t.TempDir(),
		ProcessLauncher:   DockerExecLauncher{DockerExecutable: dockerPath},
		ContainerResolver: func() (string, error) { return "existing-container", nil },
	}}
	if pointerLauncher {
		cfg.ProcessLauncher = &DockerExecLauncher{DockerExecutable: dockerPath}
	}
	fetched := false
	if live {
		cfg.RuntimeAssetsProvider = func(context.Context) (RuntimeAssets, error) {
			fetched = true
			return RuntimeAssets{EnvVars: []RuntimeEnvVar{{Key: "CURRENT_SETTING", Value: "current-value"}}}, nil
		}
	}
	host := NewSessionHost(cfg)
	defer host.Stop()
	startup, err := host.prepareAgentStartup(context.Background(), "claude-code", &agentCredential{credential: "synthetic-key", credentialKind: "api-key"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	child := exec.Command("/usr/bin/env")
	child.Env = startup.envVars
	output, err := child.Output()
	if err != nil {
		t.Fatal(err)
	}
	return string(output), fetched
}
