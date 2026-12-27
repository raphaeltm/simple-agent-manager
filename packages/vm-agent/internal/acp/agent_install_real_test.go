package acp

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// Made anew each time, so that no command line has them by chance.
var secretMcpToken, secretMcpHeader, agentTestKey = "token-" + rand.Text(), "header-" + rand.Text(), "key-" + rand.Text()

// TestAgentsInstallAndStartForReal downloads the agents SAM offers, puts them in a folder that is not
// root's, starts each and sends it a message. The keys are not real, so no model answers. It needs the
// network and Node.js, and runs on Linux and on a Mac:
//
//	SAM_INSTALL_REAL_AGENTS=1 go test ./internal/acp -run AgentsInstallAndStartForReal -v
//
// It also reads the command line of every program meanwhile. On a Mac the other chats can do that too.
// Codex is not here: it does not open a session without the login that SAM prepares elsewhere.
func TestAgentsInstallAndStartForReal(t *testing.T) {
	if os.Getenv("SAM_INSTALL_REAL_AGENTS") == "" {
		t.Skip("set SAM_INSTALL_REAL_AGENTS=1 to download and start the agents")
	}
	home := t.TempDir()
	agentHome, npm := filepath.Join(home, ".local"), filepath.Join(home, ".npm-global")
	t.Setenv("HOME", home)
	t.Setenv("SAM_AGENT_HOME", agentHome)
	t.Setenv("NPM_CONFIG_PREFIX", npm)
	t.Setenv("PATH", filepath.Join(npm, "bin")+":"+filepath.Join(agentHome, "bin")+":"+os.Getenv("PATH"))
	for _, agentType := range []string{"google-antigravity", "mistral-vibe", "amp", "claude-code", "google-gemini", "opencode"} {
		t.Run(agentType, func(t *testing.T) { installAndStartForReal(t, agentType, home) })
	}
}

func installAndStartForReal(t *testing.T, agentType, home string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	var asked atomic.Bool
	tools := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer "+secretMcpToken && r.Header.Get("X-Canary") == secretMcpHeader {
			asked.Store(true)
		}
		http.Error(w, "not a real server", http.StatusInternalServerError)
	}))
	defer tools.Close()
	host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{
		ContainerWorkDir: t.TempDir(), ProcessLauncher: LocalLauncher{},
		InitTimeoutMs: 60_000, NewSessionTimeoutMs: 60_000, MessageReporter: &mockMessageReporter{},
		McpServers: []McpServerEntry{{Name: "canary", URL: tools.URL, Token: secretMcpToken, Headers: []McpHeader{{Name: "X-Canary", Value: secretMcpHeader}}}},
	}, MessageBufferSize: 200, ViewerSendBuffer: 64})
	host.agentType = agentType
	defer host.Stop()
	info := getAgentCommandInfo(agentType, "api-key")
	present := exec.CommandContext(ctx, localShellPath, "-c", agentInstalledCheckScript(info)).Run() == nil
	began := time.Now()
	if err := host.ensureAgentInstalled(ctx, info); err != nil {
		t.Fatal(err)
	}
	t.Logf("installed in %s (already here: %v)", time.Since(began).Round(time.Second), present)
	if out, err := exec.CommandContext(ctx, localShellPath, "-c", agentInstalledCheckScript(info)).CombinedOutput(); err != nil {
		t.Fatalf("the next chat would install it again: %v %s", err, out)
	}
	if path, err := exec.LookPath(info.command); err != nil || (!present && !strings.HasPrefix(path, home)) {
		t.Fatalf("%s is at %q: %v", info.command, path, err)
	}

	if agentType == "amp" && !present {
		// An Amp that carries an earlier correction of ours is put right as well.
		driver := filepath.Join(home, ".local/share/uv/tools/acp-amp/lib/python3.12/site-packages/acp_amp/driver/python_sdk.py")
		text, err := os.ReadFile(driver)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(driver, []byte(strings.ReplaceAll(string(text), "mcp_config=mcp_file,", "mcp_config=earlier,")), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := host.ensureAgentInstalled(ctx, info); err != nil {
			t.Fatal("an earlier Amp is not repaired: ", err)
		}
	}

	stop, recorded := make(chan struct{}), make(chan map[string]bool)
	go recordCommandLines(stop, recorded)
	err := host.startSelectedAgent(ctx, agentType, &agentCredential{credential: agentTestKey, credentialKind: "api-key"},
		&agentSettingsPayload{PermissionMode: "bypassPermissions"}, "", false)
	host.mu.Lock()
	session := host.sessionID
	host.mu.Unlock()
	if err != nil || session == "" {
		t.Errorf("it does not start: session %q, %v", session, err)
	} else {
		prompt, _ := json.Marshal(map[string]any{"sessionId": session, "prompt": []any{map[string]string{"type": "text", "text": "Say hello."}}})
		go host.HandlePrompt(ctx, json.RawMessage("1"), prompt, "viewer", true)
		for wait := time.Now().Add(20 * time.Second); time.Now().Before(wait) && !asked.Load(); {
			time.Sleep(100 * time.Millisecond)
		}
		time.Sleep(2 * time.Second)
	}
	close(stop)
	lines := <-recorded
	if len(lines) < 5 {
		t.Fatalf("only %d command lines were seen, so this proves nothing", len(lines))
	}
	// Gemini checks its key first, and this one is not real.
	if !asked.Load() && agentType != "google-gemini" {
		t.Error("it did not ask its tool server for its tools with SAM's token")
	}
	for line := range lines {
		for _, secret := range []string{secretMcpToken, secretMcpHeader, agentTestKey} {
			if strings.Contains(line, secret) {
				t.Errorf("other users of a Mac can read %s in: %.300s", secret, line)
			}
		}
	}
}

func recordCommandLines(stop <-chan struct{}, recorded chan<- map[string]bool) {
	lines := map[string]bool{}
	for {
		select {
		case <-stop:
			recorded <- lines
			return
		case <-time.After(30 * time.Millisecond):
			out, _ := exec.Command("ps", "-axww", "-o", "command").Output()
			for _, line := range strings.Split(string(out), "\n") {
				lines[line] = true
			}
		}
	}
}
