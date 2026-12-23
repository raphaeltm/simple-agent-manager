package acp

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

// fakeMcpServer is a minimal Streamable HTTP MCP server with one tool. It
// records the JSON-RPC methods it receives.
type fakeMcpServer struct {
	mu      sync.Mutex
	methods []string
	auth    []string
}

func (s *fakeMcpServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
	}
	body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	_ = json.Unmarshal(body, &req)
	s.mu.Lock()
	s.methods = append(s.methods, req.Method)
	s.auth = append(s.auth, r.Header.Get("Authorization"))
	s.mu.Unlock()
	if len(req.ID) == 0 {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	var result any
	switch req.Method {
	case "initialize":
		// The revision SAM's own MCP server answers with (MCP_PROTOCOL_VERSION in apps/api).
		result = map[string]any{"protocolVersion": "2025-03-26", "capabilities": map[string]any{"tools": map[string]any{}},
			"serverInfo": map[string]any{"name": "fake-sam-mcp", "version": "1.0.0"}}
	case "tools/list":
		result = map[string]any{"tools": []any{map[string]any{"name": "probe_tool", "description": "Fixture tool.",
			"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}}}}}
	default:
		result = map[string]any{}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result})
}

func (s *fakeMcpServer) seen() ([]string, []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.methods...), append([]string(nil), s.auth...)
}

// SAM gives every Claude session its sam-mcp server over ACP as an HTTP MCP
// server (buildAcpMcpServers). Start the pinned adapter with SAM's startup env,
// register a local MCP server the same way, and assert Claude Code connects to
// it with the token and offers its tool to the model.
func TestShippedClaudeAdapterStartsSamMcpServer(t *testing.T) {
	adapter, _ := realClaudeAdapterBinaries(t)
	mcp := &fakeMcpServer{}
	mcpServer := httptest.NewServer(mcp)
	t.Cleanup(mcpServer.Close)

	var mu sync.Mutex
	var modelBodies []string
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !strings.HasSuffix(r.URL.Path, "/v1/messages") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{}`))
			return
		}
		body, _ := io.ReadAll(io.LimitReader(r.Body, 4<<20))
		mu.Lock()
		modelBodies = append(modelBodies, string(body))
		mu.Unlock()
		if strings.Contains(string(body), `"stream":true`) {
			anthropicStream(w, "Done.")
			return
		}
		anthropicMessage(w, "Done.")
	}))
	t.Cleanup(model.Close)

	host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{ContainerWorkDir: t.TempDir(), ProcessLauncher: LocalLauncher{}}})
	defer host.Stop()
	startup, err := host.prepareAgentStartup(context.Background(), "claude-code", &agentCredential{credential: "probe-only", credentialKind: "api-key"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	home := t.TempDir()
	env := append(append([]string{}, startup.envVars...), "HOME="+home, "ANTHROPIC_BASE_URL="+model.URL,
		"ANTHROPIC_API_KEY=probe-only", "DISABLE_TELEMETRY=1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
		"DISABLE_ERROR_REPORTING=1")
	stdin, stdout, stop := startACPAdapterProcess(ctx, t, home, env, adapter)
	defer stop()
	client := acpsdk.NewClientSideConnection(&sessionHostClient{host: host}, stdin, stdout)
	if _, err := client.Initialize(ctx, acpsdk.InitializeRequest{ProtocolVersion: acpsdk.ProtocolVersionNumber}); err != nil {
		t.Fatalf("initialize: %v", err)
	}
	servers := buildAcpMcpServers([]McpServerEntry{{URL: mcpServer.URL + "/mcp", Token: "mcp-probe-token"}}, "claude-code")
	session, err := client.NewSession(ctx, acpsdk.NewSessionRequest{Cwd: home, McpServers: servers})
	if err != nil {
		t.Fatalf("new session: %v", err)
	}
	if _, err := client.Prompt(ctx, acpsdk.PromptRequest{SessionId: session.SessionId,
		Prompt: []acpsdk.ContentBlock{acpsdk.TextBlock("Reply with Done.")}}); err != nil {
		t.Fatalf("prompt: %v", err)
	}

	methods, auth := mcp.seen()
	if !contains(methods, "initialize") || !contains(methods, "tools/list") {
		t.Fatalf("Claude Code never initialized the MCP server; methods seen: %v", methods)
	}
	if !contains(auth, "Bearer mcp-probe-token") {
		t.Fatalf("MCP requests did not carry the session token; Authorization headers: %q", auth)
	}
	mu.Lock()
	defer mu.Unlock()
	if !strings.Contains(strings.Join(modelBodies, "\n"), "probe_tool") {
		t.Fatalf("the MCP server's tool never reached the model (%d model requests)", len(modelBodies))
	}
}

func contains(values []string, want string) bool {
	for _, v := range values {
		if v == want {
			return true
		}
	}
	return false
}
