package acp

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
	"github.com/workspace/vm-agent/internal/samtools"
)

// recordingListener keeps the raw bytes every client sends.
type recordingListener struct {
	net.Listener
	mu  sync.Mutex
	raw bytes.Buffer
}

type recordingConn struct {
	net.Conn
	l *recordingListener
}

func (l *recordingListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return recordingConn{conn, l}, nil
}

func (c recordingConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	c.l.mu.Lock()
	c.l.raw.Write(p[:n])
	c.l.mu.Unlock()
	return n, err
}

// The pinned CLIs, started with the environment and configuration a real chat start builds, against
// the real listener. It fails when a CLI update sends its key anywhere but in Authorization: Bearer,
// calls an AI path the listener does not forward, or is refused by one of its checks. No model is
// needed: SAM's stand-in answers with an error once the model call has arrived.
//
//	SAM_STEER_CLAUDE_CODE=$(command -v claude) SAM_STEER_CODEX=$(command -v codex) \
//	  go test ./internal/acp -run TestShippedCLIsUseTheLocalAIRoute -v
func TestShippedCLIsUseTheLocalAIRoute(t *testing.T) {
	for _, tc := range []struct {
		harness  aiHarness
		binary   string
		args     []string
		optional string // a call the CLI makes that SAM's AI proxy never served
	}{
		{aiHarnesses[0], "SAM_STEER_CLAUDE_CODE", []string{"-p", "hi"}, "HEAD /ai/anthropic/api/hello"},
		{aiHarnesses[1], "SAM_STEER_CODEX", []string{"exec", "--skip-git-repo-check", "hi"}, ""},
	} {
		t.Run(tc.harness.agentType, func(t *testing.T) {
			binary := os.Getenv(tc.binary)
			if binary == "" {
				if os.Getenv(requireRealClaudeAdapterEnv) == "1" {
					t.Fatalf("%s=1 but %s is unset", requireRealClaudeAdapterEnv, tc.binary)
				}
				t.Skipf("set %s to the pinned CLI", tc.binary)
			}
			systemPath := os.Getenv("PATH") // before the fixture puts its fake docker first
			runShippedCLI(t, tc.harness, binary, tc.args, tc.optional, systemPath)
		})
	}
}

func runShippedCLI(t *testing.T, h aiHarness, binary string, args []string, optional, systemPath string) {
	forwarded := make(chan string, 100)
	sam := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if r.Header.Get("Authorization") != "Bearer "+fixtureCallbackToken {
			t.Errorf("%s %s reached SAM without the workspace credential", r.Method, r.URL.Path)
		}
		forwarded <- r.Method + " " + r.URL.Path
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, `{"type":"error","error":{"type":"invalid_request_error","message":"no model here"}}`)
	}))
	t.Cleanup(sam.Close)

	recorder := &recordingListener{}
	f := newAIRouteFixture(t, func(c *SamToolsConfig) {
		c.Proxy.Transport = sam.Client().Transport
		c.Proxy.Listen = func(string, int) (net.Listener, error) {
			l, err := net.Listen("tcp", "127.0.0.1:0")
			recorder.Listener = l
			return recorder, err
		}
	})
	f.host.config.ControlPlaneURL = sam.URL
	f.host.SetMcpServers(nil)
	cred := f.samAICredential(h)
	cred.inferenceConfig.BaseURL = sam.URL + h.basePath
	if err := f.startAgentAs(h.agentType, cred); err != nil {
		t.Fatal(err)
	}

	home := t.TempDir()
	if config, err := os.ReadFile(f.configPath); err == nil {
		if err := os.MkdirAll(filepath.Join(home, ".codex"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(home, ".codex", "config.toml"), config, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.Dir = home
	cmd.WaitDelay = 5 * time.Second // a child that keeps the output open must not hold the test
	// A devcontainer behind a proxy: the local address must not go through it.
	cmd.Env = append([]string{"PATH=" + systemPath, "HOME=" + home, "TERM=dumb",
		"HTTP_PROXY=http://127.0.0.1:1", "http_proxy=http://127.0.0.1:1"}, f.lastStartup(t).envVars...)
	out, runErr := cmd.CombinedOutput()

	reached := map[string]bool{}
	for len(forwarded) > 0 {
		reached[<-forwarded] = true
	}
	if !reached["POST "+h.basePath+h.callPath] {
		t.Fatalf("the CLI's model call never reached SAM (reached: %v, exit: %v)\n%s", reached, runErr, out)
	}
	assertRawCLIRequests(t, recorder, reached, optional)
}

// assertRawCLIRequests checks every request the CLI wrote to the local address: its key only as
// Authorization: Bearer, and no AI call the listener does not forward.
func assertRawCLIRequests(t *testing.T, recorder *recordingListener, reached map[string]bool, optional string) {
	t.Helper()
	recorder.mu.Lock()
	raw := recorder.raw.String()
	recorder.mu.Unlock()
	keys := 0
	for _, line := range strings.Split(raw, "\r\n") {
		if strings.Contains(line, samtools.AIStandInKey) {
			name, value, _ := strings.Cut(line, ":")
			if !strings.EqualFold(name, "Authorization") || strings.TrimSpace(value) != "Bearer "+samtools.AIStandInKey {
				t.Errorf("the CLI sent its key outside Authorization: Bearer, in %.60q", line)
			}
			keys++
		}
		if method, rest, ok := strings.Cut(line, " "); ok && strings.HasSuffix(line, " HTTP/1.1") && strings.HasPrefix(rest, "/ai/") {
			path, _, _ := strings.Cut(strings.TrimSuffix(rest, " HTTP/1.1"), "?")
			if call := method + " " + path; !reached[call] && call != optional {
				t.Errorf("the CLI made an AI call the listener does not forward: %s", call)
			}
		}
	}
	if keys == 0 {
		t.Error("control: the CLI sent no key at all, so nothing was checked")
	}
}

// The pinned Codex, on a subscription whose sign-in has expired, renews it at the local address a real
// chat start gives it, even in a devcontainer behind an HTTP proxy, and keeps the renewed sign-in.
//
//	SAM_STEER_CODEX=$(command -v codex) go test ./internal/acp -run TestShippedCodexRenewsItsSignInLocally -v
func TestShippedCodexRenewsItsSignInLocally(t *testing.T) {
	codex := os.Getenv("SAM_STEER_CODEX")
	if codex == "" {
		if os.Getenv(requireRealClaudeAdapterEnv) == "1" {
			t.Fatalf("%s=1 but SAM_STEER_CODEX is unset", requireRealClaudeAdapterEnv)
		}
		t.Skip("set SAM_STEER_CODEX to the pinned CLI")
	}
	systemPath := os.Getenv("PATH")
	jwt := func(name string, expires time.Time) string {
		part := func(v any) string {
			data, _ := json.Marshal(v)
			return base64.RawURLEncoding.EncodeToString(data)
		}
		return part(map[string]string{"alg": "none"}) + "." + part(map[string]any{"exp": expires.Unix(), "sub": name,
			"https://api.openai.com/auth": map[string]string{"chatgpt_account_id": "fixture-account", "chatgpt_plan_type": "pro"}}) + ".x"
	}
	signIn := func(name string, expires time.Time) map[string]string {
		return map[string]string{"id_token": jwt(name, expires), "access_token": jwt(name, expires), "refresh_token": name + "-refresh"}
	}
	renewed := make(chan string, 10)
	sam := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.URL.Path != codexSignInPath || r.URL.Query().Get("token") != fixtureCallbackToken {
			t.Errorf("SAM got %s %s without the workspace credential", r.Method, r.URL.Path)
		}
		renewed <- string(body)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(signIn("renewed", time.Now().Add(24*time.Hour)))
	}))
	t.Cleanup(sam.Close)
	f := newAIRouteFixture(t, func(c *SamToolsConfig) { c.Proxy.Transport = sam.Client().Transport })
	f.host.config.ControlPlaneURL = sam.URL
	f.host.SetMcpServers(nil)
	tokens := signIn("expired", time.Now().Add(-time.Hour))
	tokens["account_id"] = "fixture-account"
	auth, _ := json.Marshal(map[string]any{"OPENAI_API_KEY": nil, "tokens": tokens, "last_refresh": "2026-01-01T00:00:00Z"})
	if err := f.startAgentAs("openai-codex", &agentCredential{credential: string(auth), credentialKind: "oauth-token"}); err != nil {
		t.Fatal(err)
	}

	home := t.TempDir()
	authPath := filepath.Join(home, ".codex", "auth.json")
	if err := os.MkdirAll(filepath.Dir(authPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(authPath, auth, 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, codex, "exec", "--skip-git-repo-check", "hi")
	cmd.Dir = home
	cmd.WaitDelay = 5 * time.Second
	const dead = "http://127.0.0.1:1" // the devcontainer's proxy; it also keeps the model call off the internet
	cmd.Env = append([]string{"PATH=" + systemPath, "HOME=" + home, "TERM=dumb", "HTTP_PROXY=" + dead, "http_proxy=" + dead,
		"HTTPS_PROXY=" + dead, "https_proxy=" + dead}, f.lastStartup(t).envVars...)
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	select {
	case body := <-renewed:
		if !strings.Contains(body, "expired-refresh") {
			t.Fatal("the renewal did not carry the chat's own sign-in")
		}
	case <-exited:
		t.Fatalf("Codex ended without renewing its sign-in\n%s", out.String())
	}
	for deadline := time.Now().Add(20 * time.Second); ; time.Sleep(50 * time.Millisecond) {
		if saved, _ := os.ReadFile(authPath); strings.Contains(string(saved), "renewed-refresh") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Codex did not keep the renewed sign-in")
		}
	}
	cancel()
	<-exited
}

// Two Codex chats in one workspace share ~/.codex/config.toml. The first chat's process, started
// from a file that by then names the second chat, must still call its own listener, for the model
// and for SAM tools. Through the pinned adapter and CLI, whose merging of CODEX_CONFIG this relies on.
//
//	SAM_CODEX_ACP_ADAPTER=$(command -v codex-acp) SAM_CODEX_CLI=$(command -v codex) \
//	  go test ./internal/acp -run TestShippedCodexAdapterUsesItsOwnChatsRoutes -v
func TestShippedCodexAdapterUsesItsOwnChatsRoutes(t *testing.T) {
	adapter, codex := os.Getenv("SAM_CODEX_ACP_ADAPTER"), os.Getenv("SAM_CODEX_CLI")
	if adapter == "" || codex == "" {
		if os.Getenv(requireRealClaudeAdapterEnv) == "1" {
			t.Fatalf("%s=1 but the Codex adapter or CLI is unset", requireRealClaudeAdapterEnv)
		}
		t.Skip("set SAM_CODEX_ACP_ADAPTER and SAM_CODEX_CLI to the pinned versions")
	}
	systemPath := os.Getenv("PATH")
	h := aiHarnesses[1]
	first, second := newAIRouteFixture(t, nil), newAIRouteFixture(t, nil) // both write second's file
	first.cp.reply = func(w http.ResponseWriter, body []byte) {
		if strings.Contains(string(body), "probe_tool") && !strings.Contains(string(body), "function_call_output") {
			writeResponsesTurn(w, 1, map[string]any{"type": "function_call", "call_id": "sam-call",
				"namespace": "mcp__sam_mcp", "name": "probe_tool", "arguments": "{}"})
			return
		}
		writeResponsesTurn(w, 2, map[string]any{"type": "message", "role": "assistant", "id": "msg-1",
			"content": []any{map[string]any{"type": "output_text", "text": "Done"}}})
	}
	for _, f := range []*aiRouteFixture{first, second} {
		if err := f.startAgentAs(h.agentType, f.samAICredential(h)); err != nil {
			t.Fatal(err)
		}
	}
	config, err := os.ReadFile(second.configPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(config), envValue(second.lastStartup(t).envVars, h.baseEnv)) {
		t.Fatal("control: the shared file does not name the second chat")
	}
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".codex"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".codex", "config.toml"), config, 0o600); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	host, _ := newInteractionHost(newInteractionRecorder(t, http.StatusCreated))
	defer host.Stop()
	command, args := adapterCommand(adapter)
	t.Setenv("PATH", systemPath)
	stdin, stdout, stop := startACPAdapterProcess(ctx, t, home,
		append([]string{"HOME=" + home, "CODEX_HOME=" + filepath.Join(home, ".codex"), "CODEX_PATH=" + codex}, first.lastStartup(t).envVars...), command, args...)
	defer stop()
	client := acpsdk.NewClientSideConnection(&sessionHostClient{host: host, interactionGeneration: host.interactionGeneration}, stdin, stdout)
	host.acpConn = client
	if _, err := host.initializeACP(ctx, "openai-codex", 20*time.Second); err != nil {
		t.Fatalf("ACP initialize: %v", err)
	}
	session, err := client.NewSession(ctx, acpsdk.NewSessionRequest{Cwd: home, McpServers: []acpsdk.McpServer{}})
	if err != nil {
		t.Fatalf("ACP new session: %v", err)
	}
	if _, err := client.Prompt(ctx, acpsdk.PromptRequest{SessionId: session.SessionId, Prompt: []acpsdk.ContentBlock{acpsdk.TextBlock("hi")}}); err != nil {
		t.Fatalf("prompt: %v", err)
	}
	if first.cp.aiCalls() == 0 || second.cp.aiCalls() != 0 {
		t.Errorf("model calls: %d on the chat's own route, %d on the other chat's; want some and none", first.cp.aiCalls(), second.cp.aiCalls())
	}
	// Before it knows any chat, Codex lists the tools of the servers in the shared file once. Tools a
	// chat calls go through that chat's own configuration.
	const call = "tools/call"
	if own, other := first.endpoint.methods(), second.endpoint.methods(); !slices.Contains(own, call) || slices.Contains(other, call) {
		t.Errorf("SAM tools: %v on the chat's own route, %v on the other chat's; want the tool call on its own only", own, other)
	}
}
