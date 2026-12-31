package acp

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

// requireRealClaudeAdapterEnv names the switch CI sets (VM Agent Test) so the
// real-adapter Claude tests fail instead of skipping when their binaries are
// missing.
const requireRealClaudeAdapterEnv = "SAM_REQUIRE_REAL_CLAUDE_ADAPTER_TESTS"

// realClaudeAdapterBinaries returns the pinned claude-agent-acp and Claude Code
// binaries for the real-adapter tests, skipping locally when they are not set.
func realClaudeAdapterBinaries(t *testing.T) (adapter, cli string) {
	t.Helper()
	adapter, cli = os.Getenv("SAM_STEER_CLAUDE_ACP"), os.Getenv("SAM_STEER_CLAUDE_CODE")
	if adapter == "" || cli == "" {
		if os.Getenv(requireRealClaudeAdapterEnv) == "1" {
			t.Fatalf("%s=1 but SAM_STEER_CLAUDE_ACP or SAM_STEER_CLAUDE_CODE is unset", requireRealClaudeAdapterEnv)
		}
		t.Skip("set SAM_STEER_CLAUDE_ACP and SAM_STEER_CLAUDE_CODE to the pinned claude-agent-acp and claude binaries")
	}
	return adapter, cli
}

func TestClaudeStartupRunsVerifiedCompanionCLI(t *testing.T) {
	// A value inherited from the profile must not point the adapter elsewhere.
	host := NewSessionHost(SessionHostConfig{
		GatewayConfig: GatewayConfig{ContainerWorkDir: t.TempDir(), ProcessLauncher: LocalLauncher{}},
		RuntimeAssetsProvider: func(context.Context) (RuntimeAssets, error) {
			return RuntimeAssets{EnvVars: []RuntimeEnvVar{{Key: claudeCodeExecutableEnv, Value: "/opt/other/claude"}}}, nil
		},
	})
	defer host.Stop()
	startup, err := host.prepareAgentStartup(context.Background(), "claude-code", &agentCredential{credential: "probe-only", credentialKind: "api-key"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	var executables []string
	for _, entry := range startup.envVars {
		if strings.HasPrefix(entry, claudeCodeExecutableEnv+"=") {
			executables = append(executables, entry)
		}
	}
	if len(executables) != 1 || executables[0] != claudeCodeExecutableEnv+"=claude" {
		t.Fatalf("Claude startup %s entries = %v, want exactly the companion claude", claudeCodeExecutableEnv, executables)
	}
	if !hasEnvVar(startup.envVars, "DISABLE_AUTOUPDATER") {
		t.Fatal("Claude startup env lets the companion CLI update itself away from the pin")
	}
	if !strings.Contains(startup.info.validationCmd, "claude --version") {
		t.Fatal("installed-check no longer verifies the companion CLI the adapter runs")
	}
}

// The adapter bundles its own Claude Code inside its Agent SDK, which can trail
// the companion CLI that SAM installs and version-checks. Start the pinned
// adapter with the environment SessionHost startup builds and prove it ran the
// companion CLI: a recording shim named `claude` first on PATH is invoked, and
// the model request names the companion's version. The control starts the same
// adapter without SAM's environment and must not touch the shim.
//
//	SAM_STEER_CLAUDE_ACP=$(command -v claude-agent-acp) SAM_STEER_CLAUDE_CODE=$(command -v claude) \
//	  go test ./internal/acp -run CompanionCLI -v
func TestShippedClaudeAdapterRunsCompanionCLI(t *testing.T) {
	adapter, cli := realClaudeAdapterBinaries(t)
	out, err := exec.Command(cli, "--version").Output()
	if err != nil {
		t.Fatalf("companion claude: %v", err)
	}
	companion := regexp.MustCompile(`\d+\.\d+\.\d+`).FindString(string(out))
	if companion == "" {
		t.Fatalf("unparseable claude --version %q", out)
	}
	shimDir, marker := t.TempDir(), filepath.Join(t.TempDir(), "invoked")
	shim := "#!/bin/sh\necho invoked >> '" + marker + "'\nexec '" + cli + "' \"$@\"\n"
	if err := writeExecFixture(filepath.Join(shimDir, "claude"), []byte(shim), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", shimDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{ContainerWorkDir: t.TempDir(), ProcessLauncher: LocalLauncher{}}})
	defer host.Stop()
	startup, err := host.prepareAgentStartup(context.Background(), "claude-code", &agentCredential{credential: "probe-only", credentialKind: "api-key"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	production := claudeUserAgentVersion(t, host, adapter, startup.envVars)
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("SAM's startup env did not run the companion claude on PATH (model request from %s)", production)
	}
	if production != companion {
		t.Fatalf("model request came from Claude Code %s, want the companion CLI %s", production, companion)
	}

	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	bundled := claudeUserAgentVersion(t, host, adapter, nil)
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("control: the adapter ran the companion claude without SAM's env, so the test cannot discriminate")
	}
	t.Logf("SAM's env ran companion Claude Code %s; without it the adapter ran bundled %s", production, bundled)
}

// claudeUserAgentVersion prompts the adapter once against a local model server
// and returns the Claude Code version named in the model request's User-Agent.
func claudeUserAgentVersion(t *testing.T, host *SessionHost, adapter string, startupEnv []string) string {
	t.Helper()
	var mu sync.Mutex
	var agents []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !strings.HasSuffix(r.URL.Path, "/v1/messages") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{}`))
			return
		}
		mu.Lock()
		agents = append(agents, r.Header.Get("User-Agent"))
		mu.Unlock()
		var body strings.Builder
		buf := make([]byte, 4096)
		for {
			n, readErr := r.Body.Read(buf)
			body.Write(buf[:n])
			if readErr != nil {
				break
			}
		}
		if strings.Contains(body.String(), `"stream":true`) {
			anthropicStream(w, "Done.")
			return
		}
		anthropicMessage(w, "Done.")
	}))
	t.Cleanup(server.Close)

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	home := t.TempDir()
	env := append(append([]string{}, startupEnv...), "HOME="+home, "ANTHROPIC_BASE_URL="+server.URL,
		"ANTHROPIC_API_KEY=probe-only", "DISABLE_TELEMETRY=1", "DISABLE_AUTOUPDATER=1",
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1", "DISABLE_ERROR_REPORTING=1")
	stdin, stdout, stop := startACPAdapterProcess(ctx, t, home, env, adapter)
	defer stop()
	client := acpsdk.NewClientSideConnection(&sessionHostClient{host: host}, stdin, stdout)
	if _, err := client.Initialize(ctx, acpsdk.InitializeRequest{ProtocolVersion: acpsdk.ProtocolVersionNumber}); err != nil {
		t.Fatalf("initialize: %v", err)
	}
	session, err := client.NewSession(ctx, acpsdk.NewSessionRequest{Cwd: home, McpServers: []acpsdk.McpServer{}})
	if err != nil {
		t.Fatalf("new session: %v", err)
	}
	if _, err := client.Prompt(ctx, acpsdk.PromptRequest{SessionId: session.SessionId,
		Prompt: []acpsdk.ContentBlock{acpsdk.TextBlock("Reply with Done.")}}); err != nil {
		t.Fatalf("prompt: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	for _, ua := range agents {
		if v := regexp.MustCompile(`claude-cli/(\d+\.\d+\.\d+)`).FindStringSubmatch(ua); len(v) == 2 {
			return v[1]
		}
	}
	t.Fatalf("no model request carried a claude-cli User-Agent: %q", agents)
	return ""
}
