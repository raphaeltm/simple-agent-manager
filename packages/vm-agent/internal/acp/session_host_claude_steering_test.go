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

func testClaudeQueuedToolNotice(t *testing.T, adapter, cli string, cancelTurn bool) {
	home := t.TempDir()
	ready, release := filepath.Join(home, "ready"), filepath.Join(home, "release")
	t.Cleanup(func() { _ = os.WriteFile(release, nil, 0600) })
	model, modelURL := newClaudeQueuedToolModel(t, ready, release)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	completions := make(chan promptCompletion, 4)
	host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{
		SessionID: "claude-notice", WorkspaceID: "claude-notice", ErrorReporter: &lifecycleRecorder{}, MessageReporter: &mockMessageReporter{},
		OnPromptComplete: func(reason string, err error) { completions <- promptCompletion{stopReason: reason, err: err} },
	}, MessageBufferSize: 200, ViewerSendBuffer: 64})
	defer host.Stop()
	stdin, stdout, stop := startACPAdapterProcess(ctx, t, home, []string{"HOME=" + home, "CLAUDE_CODE_EXECUTABLE=" + cli, "ANTHROPIC_BASE_URL=" + modelURL, "ANTHROPIC_API_KEY=probe-only", "DISABLE_TELEMETRY=1", "DISABLE_AUTOUPDATER=1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1", "DISABLE_ERROR_REPORTING=1"}, adapter)
	defer stop()
	client := acpsdk.NewClientSideConnection(&sessionHostClient{host: host}, stdin, stdout)
	host.mu.Lock()
	host.acpConn = client
	host.agentType = "claude-code"
	_, err := host.initializeACP(ctx, "claude-code", 30*time.Second)
	host.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	session, err := client.NewSession(ctx, acpsdk.NewSessionRequest{Cwd: home, McpServers: []acpsdk.McpServer{}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = client.SetSessionMode(ctx, acpsdk.SetSessionModeRequest{SessionId: session.SessionId, ModeId: "bypassPermissions"}); err != nil {
		t.Fatal(err)
	}
	host.mu.Lock()
	host.setSessionIDLocked(session.SessionId)
	host.setStatusLocked(HostReady)
	host.mu.Unlock()
	prompt := func(text, id string) {
		params, _ := json.Marshal(map[string]any{"prompt": []map[string]string{{"type": "text", "text": text}}})
		go host.HandlePrompt(context.Background(), json.RawMessage(`"`+id+`"`), params, "control-plane", false)
	}
	prompt("Run the two bounded Bash diagnostics.", "initial")
	waitForClaudeBash(t, ctx, ready)
	var steerResult SteerResult
	claimed := false
	if cancelTurn {
		host.CancelPromptFromControlPlane()
	} else {
		steerResult = host.Steer(steerProbeText, "system-event", func(int64) error { claimed = true; return nil })

	}
	// Keep the first tool executing through the early-steer cancellation window.
	time.Sleep(time.Second)
	if err := os.WriteFile(release, nil, 0600); err != nil {
		t.Fatal(err)
	}
	c := waitForClaudeCompletion(t, ctx, completions, "turn never finished")
	if !cancelTurn && c.err != nil {
		t.Fatalf("notice ended work: %+v", c)
	}
	// This is the ordinary queue continuation after an unsupported steer. SAM's
	// real API/ProjectData queue path is covered by the delivery integration test.
	prompt(steerProbeText, "queued-notice")
	if c := waitForClaudeCompletion(t, ctx, completions, "queued notice never completed"); c.err != nil {
		t.Fatal(c.err)
	}
	all := strings.Join(model.calls(), "\n")
	if !strings.Contains(all, "STEER-PROBE") {
		t.Fatal("notice did not reach the model in the next prompt")
	}
	interrupted := strings.Contains(all, "[Request interrupted by user") || claudeTranscriptInterrupted(home)
	if cancelTurn {
		if !interrupted {
			t.Fatal("genuine stop did not produce the user-interruption signal")
		}
		return
	}
	assertClaudeNoticePreservesWork(t, host, all, interrupted, steerResult, claimed)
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
	home := t.TempDir()
	ready, release := filepath.Join(home, "ready"), filepath.Join(home, "release")
	t.Cleanup(func() { _ = os.WriteFile(release, nil, 0600) })
	model, modelURL := newClaudeQueuedToolModel(t, ready, release)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	completions := make(chan promptCompletion, 4)
	host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{
		SessionID: "claude-steer", WorkspaceID: "claude-steer", ErrorReporter: &lifecycleRecorder{}, MessageReporter: &mockMessageReporter{},
		OnPromptComplete: func(reason string, err error) { completions <- promptCompletion{stopReason: reason, err: err} },
	}, MessageBufferSize: 200, ViewerSendBuffer: 64})
	defer host.Stop()
	stdin, stdout, stop := startACPAdapterProcess(ctx, t, home, []string{"HOME=" + home, "CLAUDE_CODE_EXECUTABLE=" + cli, "ANTHROPIC_BASE_URL=" + modelURL, "ANTHROPIC_API_KEY=probe-only", "DISABLE_TELEMETRY=1", "DISABLE_AUTOUPDATER=1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1", "DISABLE_ERROR_REPORTING=1"}, adapter)
	defer stop()
	client := acpsdk.NewClientSideConnection(&sessionHostClient{host: host}, stdin, stdout)
	host.mu.Lock()
	host.acpConn = client
	host.agentType = "claude-code"
	_, err := host.initializeACP(ctx, "claude-code", 30*time.Second)
	support := host.steering
	host.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	if support.Version != claudeACPSteerSafeVersion || !host.SteeringSupported() {
		t.Fatalf("patched adapter not recognised as steerable: %+v", support)
	}
	session, err := client.NewSession(ctx, acpsdk.NewSessionRequest{Cwd: home, McpServers: []acpsdk.McpServer{}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = client.SetSessionMode(ctx, acpsdk.SetSessionModeRequest{SessionId: session.SessionId, ModeId: "bypassPermissions"}); err != nil {
		t.Fatal(err)
	}
	host.mu.Lock()
	host.setSessionIDLocked(session.SessionId)
	host.setStatusLocked(HostReady)
	host.mu.Unlock()

	params, _ := json.Marshal(map[string]any{"prompt": []map[string]string{{"type": "text", "text": "Run the two bounded Bash diagnostics."}}})
	go host.HandlePrompt(context.Background(), json.RawMessage(`"initial"`), params, "control-plane", false)
	waitForClaudeBash(t, ctx, ready)
	claimed := false
	steer := host.Steer(steerProbeText, "msg-steer", func(int64) error { claimed = true; return nil })
	if steer.Outcome != SteerInjected || !claimed {
		t.Fatalf("steer during queued tools = %+v claimed=%v, want injected", steer, claimed)
	}
	// Keep the first tool executing through the window where a priority "now"
	// steer aborts the queued second tool.
	time.Sleep(time.Second)
	if err := os.WriteFile(release, nil, 0600); err != nil {
		t.Fatal(err)
	}
	c := waitForClaudeCompletion(t, ctx, completions, "turn never finished")
	if c.err != nil {
		t.Fatalf("steered turn failed: %+v", c)
	}
	all := strings.Join(model.calls(), "\n")
	if strings.Contains(all, "The user doesn't want") || strings.Contains(all, "STOP what you are doing") ||
		strings.Contains(all, "[Request interrupted by user") || claudeTranscriptInterrupted(home) {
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
	select {
	case c := <-completions:
		t.Fatalf("second completion for one turn: %+v", c)
	case <-time.After(500 * time.Millisecond):
	}
}
