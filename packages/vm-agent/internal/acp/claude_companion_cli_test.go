package acp

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

// The adapter bundles its own Claude Code inside its Agent SDK, which can trail
// the companion CLI that SAM installs and version-checks. Run the pinned
// adapter with the environment production adds for Claude Code and assert the
// model request comes from the companion CLI's version. The control runs the
// same adapter without that environment and must reach the model from a
// different (bundled) version, so the assertion cannot pass by coincidence.
//
//	SAM_STEER_CLAUDE_ACP=$(command -v claude-agent-acp) go test ./internal/acp -run CompanionCLI -v
func TestShippedClaudeAdapterRunsCompanionCLI(t *testing.T) {
	adapter := os.Getenv("SAM_STEER_CLAUDE_ACP")
	if adapter == "" {
		t.Skip("set SAM_STEER_CLAUDE_ACP to the pinned claude-agent-acp binary; the companion claude must be on PATH")
	}
	out, err := exec.Command("claude", "--version").Output()
	if err != nil {
		t.Fatalf("companion claude not on PATH: %v", err)
	}
	companion := regexp.MustCompile(`\d+\.\d+\.\d+`).FindString(string(out))
	if companion == "" {
		t.Fatalf("unparseable claude --version %q", out)
	}

	host := newTestSessionHost(t)
	defer host.Stop()
	// The environment SessionHost startup adds for Claude Code (prepareAgentStartup).
	productionEnv, _ := host.applyModelAndExtraEnv("claude-code", nil, nil)
	production := claudeUserAgentVersion(t, host, adapter, productionEnv)
	if production != companion {
		t.Fatalf("model request came from Claude Code %s, want the companion CLI %s", production, companion)
	}
	bundled := claudeUserAgentVersion(t, host, adapter, nil)
	if bundled == companion {
		t.Skipf("bundled Claude Code equals the companion (%s); the control cannot discriminate", companion)
	}
	t.Logf("production env ran companion Claude Code %s; without it the adapter ran bundled %s", production, bundled)
}

// claudeUserAgentVersion prompts the adapter once against a local model server
// and returns the Claude Code version named in the model request's User-Agent.
func claudeUserAgentVersion(t *testing.T, host *SessionHost, adapter string, extraEnv []string) string {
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
	env := append([]string{"HOME=" + home, "ANTHROPIC_BASE_URL=" + server.URL, "ANTHROPIC_API_KEY=probe-only",
		"DISABLE_TELEMETRY=1", "DISABLE_AUTOUPDATER=1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
		"DISABLE_ERROR_REPORTING=1"}, extraEnv...)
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
