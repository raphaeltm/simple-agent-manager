package acp

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

// Run with the pinned install-manifest Claude ACP and CLI binaries. Only the
// model is substituted, so the real SDK's queued-tool cancellation text reaches
// the assertions. A text-only mock response cannot expose this defect.
func TestShippedClaudeQueuedNoticesPreserveStopSemantics(t *testing.T) {
	adapter, cli := os.Getenv("SAM_STEER_CLAUDE_ACP"), os.Getenv("SAM_STEER_CLAUDE_CODE")
	if adapter == "" || cli == "" {
		t.Skip("set SAM_STEER_CLAUDE_ACP and SAM_STEER_CLAUDE_CODE to pinned binaries")
	}
	for _, cancelTurn := range []bool{false, true} {
		name := "system_notice"
		if cancelTurn {
			name = "genuine_user_stop"
		}
		t.Run(name, func(t *testing.T) { testClaudeQueuedToolNotice(t, adapter, cli, cancelTurn) })
	}
}

// claudeToolHarness runs a real Claude ACP and CLI behind a real SessionHost,
// with a mock model that answers the first turn with two Bash tools: the first
// blocks until released, the second is queued behind it.
type claudeToolHarness struct {
	ctx                  context.Context
	host                 *SessionHost
	model                *steerModel
	home, ready, release string
	completions          chan promptCompletion
}

func startClaudeToolHarness(t *testing.T, adapter, cli string) *claudeToolHarness {
	t.Helper()
	h := &claudeToolHarness{home: t.TempDir(), completions: make(chan promptCompletion, 4)}
	h.ready, h.release = filepath.Join(h.home, "ready"), filepath.Join(h.home, "release")
	t.Cleanup(func() { _ = os.WriteFile(h.release, nil, 0600) })
	model, modelURL := newClaudeQueuedToolModel(t, h.ready, h.release)
	h.model = model
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	h.ctx = ctx
	h.host = NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{
		SessionID: "claude-tools", WorkspaceID: "claude-tools", ErrorReporter: &lifecycleRecorder{}, MessageReporter: &mockMessageReporter{},
		OnPromptComplete: func(reason string, err error) { h.completions <- promptCompletion{stopReason: reason, err: err} },
	}, MessageBufferSize: 200, ViewerSendBuffer: 64})
	t.Cleanup(h.host.Stop)
	stdin, stdout, stop := startACPAdapterProcess(ctx, t, h.home, []string{"HOME=" + h.home, "CLAUDE_CODE_EXECUTABLE=" + cli, "ANTHROPIC_BASE_URL=" + modelURL, "ANTHROPIC_API_KEY=probe-only", "DISABLE_TELEMETRY=1", "DISABLE_AUTOUPDATER=1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1", "DISABLE_ERROR_REPORTING=1"}, adapter)
	t.Cleanup(stop)
	client := acpsdk.NewClientSideConnection(&sessionHostClient{host: h.host}, stdin, stdout)
	h.host.mu.Lock()
	h.host.acpConn = client
	h.host.agentType = "claude-code"
	_, err := h.host.initializeACP(ctx, "claude-code", 30*time.Second)
	h.host.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	session, err := client.NewSession(ctx, acpsdk.NewSessionRequest{Cwd: h.home, McpServers: []acpsdk.McpServer{}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = client.SetSessionMode(ctx, acpsdk.SetSessionModeRequest{SessionId: session.SessionId, ModeId: "bypassPermissions"}); err != nil {
		t.Fatal(err)
	}
	h.host.mu.Lock()
	h.host.setSessionIDLocked(session.SessionId)
	h.host.setStatusLocked(HostReady)
	h.host.mu.Unlock()
	return h
}

func (h *claudeToolHarness) prompt(text, id string) {
	params, _ := json.Marshal(map[string]any{"prompt": []map[string]string{{"type": "text", "text": text}}})
	go h.host.HandlePrompt(context.Background(), json.RawMessage(`"`+id+`"`), params, "control-plane", false)
}

// startTools starts the two-tool turn and returns once the first tool runs.
func (h *claudeToolHarness) startTools(t *testing.T) {
	t.Helper()
	h.prompt("Run the two bounded Bash diagnostics.", "initial")
	waitForClaudeBash(t, h.ctx, h.ready)
}

// finishTools keeps the first tool running through the window in which a
// priority "now" steer aborts the queued second tool, then releases it and
// waits for the turn to complete.
func (h *claudeToolHarness) finishTools(t *testing.T) promptCompletion {
	t.Helper()
	time.Sleep(time.Second)
	if err := os.WriteFile(h.release, nil, 0600); err != nil {
		t.Fatal(err)
	}
	return waitForClaudeCompletion(t, h.ctx, h.completions, "turn never finished")
}

func (h *claudeToolHarness) modelText() string { return strings.Join(h.model.calls(), "\n") }

func (h *claudeToolHarness) interrupted() bool {
	return strings.Contains(h.modelText(), "[Request interrupted by user") || claudeTranscriptInterrupted(h.home)
}

func testClaudeQueuedToolNotice(t *testing.T, adapter, cli string, cancelTurn bool) {
	h := startClaudeToolHarness(t, adapter, cli)
	h.startTools(t)
	var steerResult SteerResult
	claimed := false
	if cancelTurn {
		h.host.CancelPromptFromControlPlane()
	} else {
		steerResult = h.host.Steer(steerProbeText, "system-event", func(int64) error { claimed = true; return nil })
	}
	if c := h.finishTools(t); !cancelTurn && c.err != nil {
		t.Fatalf("notice ended work: %+v", c)
	}
	// This is the ordinary queue continuation after an unsupported steer. SAM's
	// real API/ProjectData queue path is covered by the delivery integration test.
	h.prompt(steerProbeText, "queued-notice")
	if c := waitForClaudeCompletion(t, h.ctx, h.completions, "queued notice never completed"); c.err != nil {
		t.Fatal(c.err)
	}
	if !strings.Contains(h.modelText(), "STEER-PROBE") {
		t.Fatal("notice did not reach the model in the next prompt")
	}
	if cancelTurn {
		if !h.interrupted() {
			t.Fatal("genuine stop did not produce the user-interruption signal")
		}
		return
	}
	assertClaudeNoticePreservesWork(t, h.host, h.modelText(), h.interrupted(), steerResult, claimed)
}

func newClaudeQueuedToolModel(t *testing.T, ready, release string) (*steerModel, string) {
	t.Helper()
	var issued atomic.Bool
	model, server := newSteerModel(t, func(path string) bool { return strings.HasSuffix(path, "/v1/messages") }, nil)
	model.hold = func(string) bool { return false }
	model.respond = func(w http.ResponseWriter, _ int, body string) {
		if strings.Contains(body, `"name":"Bash"`) && !issued.Swap(true) {
			anthropicQueuedBash(w, t, "touch "+ready+"; while [ ! -f "+release+" ]; do sleep 0.05; done; printf TOOL_DONE")
		} else if strings.Contains(body, `"stream":true`) {
			anthropicStream(w, "Completed bounded work.")
		} else {
			anthropicMessage(w, "Diagnostic")
		}
	}
	return model, server.URL
}

func waitForClaudeBash(t *testing.T, ctx context.Context, ready string) {
	t.Helper()
	for {
		if _, err := os.Stat(ready); err == nil {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("first Bash did not start")
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func waitForClaudeCompletion(t *testing.T, ctx context.Context, completions <-chan promptCompletion, message string) promptCompletion {
	t.Helper()
	select {
	case c := <-completions:
		return c
	case <-ctx.Done():
		t.Fatal(message)
		return promptCompletion{}
	}
}

func claudeTranscriptInterrupted(home string) bool {
	// SDK transcripts retain the genuine cancel even when the next API request
	// normalizes history differently. Inspect only message content, not prompts.
	interrupted := false
	_ = filepath.WalkDir(filepath.Join(home, ".claude"), func(path string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() && strings.HasSuffix(path, ".jsonl") {
			b, _ := os.ReadFile(path)
			interrupted = interrupted || strings.Contains(string(b), "[Request interrupted by user")
		}
		return nil
	})
	return interrupted
}

func assertClaudeNoticePreservesWork(t *testing.T, host *SessionHost, all string, interrupted bool, steerResult SteerResult, claimed bool) {
	t.Helper()
	if interrupted || strings.Contains(all, "The user doesn't want") || strings.Contains(all, "STOP what you are doing") {
		t.Fatal("system notice manufactured a human-stop signal")
	}
	if steerResult.Outcome != SteerUnsupported || steerResult.Consumed() || claimed {
		t.Fatalf("notice should stay unclaimed in queue: %+v claimed=%v", steerResult, claimed)
	}
	if host.SteeringSupported() {
		t.Fatal("unsafe Claude steering advertised")
	}
	if !strings.Contains(all, "TOOL_DONE") || !strings.Contains(all, "QUEUED_DONE") {
		t.Fatal("original queued tools did not both complete")
	}
}

func anthropicQueuedBash(w http.ResponseWriter, t *testing.T, command string) {
	t.Helper()
	events := []map[string]any{{"type": "message_start", "message": map[string]any{"id": "msg_tools", "type": "message", "role": "assistant", "model": "claude-probe", "content": []any{}, "stop_reason": nil, "stop_sequence": nil, "usage": map[string]any{"input_tokens": 1, "output_tokens": 1}}}}
	for i, cmd := range []string{command, "printf QUEUED_DONE"} {
		events = append(events, map[string]any{"type": "content_block_start", "index": i, "content_block": map[string]any{"type": "tool_use", "id": []string{"first_tool", "queued_tool"}[i], "name": "Bash", "input": map[string]any{}}}, map[string]any{"type": "content_block_delta", "index": i, "delta": map[string]any{"type": "input_json_delta", "partial_json": mustJSON(t, map[string]any{"command": cmd, "timeout": 30000, "description": "Bounded queued-tool diagnostic"})}}, map[string]any{"type": "content_block_stop", "index": i})
	}
	events = append(events, map[string]any{"type": "message_delta", "delta": map[string]any{"stop_reason": "tool_use", "stop_sequence": nil}, "usage": map[string]any{"output_tokens": 1}}, map[string]any{"type": "message_stop"})
	sseEvents(w, events...)
}

// SAM's patched Claude ACP (claude_acp_patch.sh) steers at priority "next".
// Through the real SessionHost, steer while the first of two queued Bash tools
// runs: both tools must complete, the steer must reach the model inside the
// same turn, and no human-stop text may appear anywhere. Run with the pinned
// CLI and an adapter install that claude_acp_patch.sh has patched.
func TestPatchedClaudeSteerJoinsTurnWithoutFalseStop(t *testing.T) {
	adapter, cli := os.Getenv("SAM_STEER_CLAUDE_ACP_PATCHED"), os.Getenv("SAM_STEER_CLAUDE_CODE")
	if adapter == "" || cli == "" {
		t.Skip("set SAM_STEER_CLAUDE_ACP_PATCHED (patched claude-agent-acp bin) and SAM_STEER_CLAUDE_CODE")
	}
	h := startClaudeToolHarness(t, adapter, cli)
	if !h.host.SteeringSupported() {
		t.Fatalf("patched adapter not recognised as steerable: %+v", h.host.steering)
	}
	h.startTools(t)
	claimed := false
	steer := h.host.Steer(steerProbeText, "msg-steer", func(int64) error { claimed = true; return nil })
	if steer.Outcome != SteerInjected || !claimed {
		t.Fatalf("steer during queued tools = %+v claimed=%v, want injected", steer, claimed)
	}
	if c := h.finishTools(t); c.err != nil {
		t.Fatalf("steered turn failed: %+v", c)
	}
	assertClaudeSteerJoinedTurn(t, h)
	select {
	case c := <-h.completions:
		t.Fatalf("second completion for one turn: %+v", c)
	case <-time.After(500 * time.Millisecond):
	}
}

func assertClaudeSteerJoinedTurn(t *testing.T, h *claudeToolHarness) {
	t.Helper()
	all := h.modelText()
	if strings.Contains(all, "The user doesn't want") || strings.Contains(all, "STOP what you are doing") || h.interrupted() {
		t.Fatal("steer manufactured a human-stop signal")
	}
	if !strings.Contains(all, "TOOL_DONE") || !strings.Contains(all, "QUEUED_DONE") {
		t.Fatal("queued tools did not both complete")
	}
	if !strings.Contains(all, "STEER-PROBE") {
		t.Fatal("steer never reached the model during the turn")
	}
	if !strings.Contains(all, "The user sent a new message while you were working") {
		t.Fatal("steer did not arrive as a mid-turn user message")
	}
}
