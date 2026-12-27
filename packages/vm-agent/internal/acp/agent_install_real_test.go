package acp

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestPythonAndArchiveAgentsInstallForReal downloads the agents that do not come from npm alone, puts
// them in a folder that is not root's, and starts each until it has opened a session. The keys are not
// real: nobody is asked for an answer. It needs the network and Node.js, and runs on Linux and on a Mac:
//
//	SAM_INSTALL_REAL_AGENTS=1 go test ./internal/acp -run InstallForReal -v
func TestPythonAndArchiveAgentsInstallForReal(t *testing.T) {
	if os.Getenv("SAM_INSTALL_REAL_AGENTS") == "" {
		t.Skip("set SAM_INSTALL_REAL_AGENTS=1 to download and start the agents")
	}
	home := t.TempDir()
	agentHome, npm := filepath.Join(home, ".local"), filepath.Join(home, ".npm-global")
	t.Setenv("HOME", home)
	t.Setenv("SAM_AGENT_HOME", agentHome)
	t.Setenv("NPM_CONFIG_PREFIX", npm)
	t.Setenv("PATH", filepath.Join(npm, "bin")+":"+filepath.Join(agentHome, "bin")+":"+os.Getenv("PATH"))
	for _, agentType := range []string{"google-antigravity", "mistral-vibe", "amp"} {
		t.Run(agentType, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
			defer cancel()
			host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{
				ContainerWorkDir: t.TempDir(), ProcessLauncher: LocalLauncher{},
				InitTimeoutMs: 60_000, NewSessionTimeoutMs: 60_000,
			}})
			host.agentType = agentType
			t.Cleanup(host.Stop)
			info := getAgentCommandInfo(agentType, "api-key")
			began := time.Now()
			if err := host.ensureAgentInstalled(ctx, info); err != nil {
				t.Fatal(err)
			}
			t.Logf("installed in %s", time.Since(began).Round(time.Second))
			if out, err := exec.CommandContext(ctx, localShellPath, "-c", agentInstalledCheckScript(info)).CombinedOutput(); err != nil {
				t.Fatalf("the next chat would install it again: %v %s", err, out)
			}
			if path, err := exec.LookPath(info.command); err != nil || !strings.HasPrefix(path, home) {
				t.Fatalf("%s is at %q: %v", info.command, path, err)
			}
			if err := host.startSelectedAgent(ctx, agentType, &agentCredential{credential: "placeholder", credentialKind: "api-key"},
				&agentSettingsPayload{PermissionMode: "bypassPermissions"}, "", false); err != nil {
				t.Fatalf("it does not start: %v", err)
			}
			host.mu.Lock()
			defer host.mu.Unlock()
			if host.sessionID == "" {
				t.Fatal("no session was opened")
			}
		})
	}
	packages := filepath.Join(agentHome, "share/uv/tools/acp-amp/lib/python3.12/site-packages")
	for file, want := range map[string]string{
		"acp_amp/driver/python_sdk.py": "MCPConfig(servers=cleaned)",
		"amp_sdk/types.py":             `"group"]] = "private"`,
	} {
		if content, err := os.ReadFile(filepath.Join(packages, file)); err != nil || !strings.Contains(string(content), want) {
			t.Errorf("%s is not corrected: %v", file, err)
		}
	}
}
