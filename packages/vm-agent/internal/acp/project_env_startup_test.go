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
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	for _, live := range []bool{false, true} {
		t.Run(map[bool]string{false: "legacy-without-provider", true: "live-overlay"}[live], func(t *testing.T) {
			cfg := SessionHostConfig{GatewayConfig: GatewayConfig{
				SessionID: "test-session", WorkspaceID: "test-workspace", ContainerWorkDir: t.TempDir(),
				ContainerResolver: func() (string, error) { return "existing-container", nil },
			}}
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
			env := string(output)
			if !strings.Contains(env, "SAM_WORKSPACE_ID=test-workspace\n") {
				t.Fatal("platform environment was lost")
			}
			if live {
				if !fetched || !strings.Contains(env, "CURRENT_SETTING=current-value\n") {
					t.Fatal("live overlay was not applied")
				}
				if strings.Contains(env, "REMOVED_SETTING=") {
					t.Fatal("removed setting survived from the bootstrap snapshot")
				}
			} else if !strings.Contains(env, "REMOVED_SETTING=bootstrap-value\n") || !strings.Contains(env, "CURRENT_SETTING=old-value\n") {
				t.Fatal("legacy startup without a provider must preserve its bootstrap environment")
			}
		})
	}
}
