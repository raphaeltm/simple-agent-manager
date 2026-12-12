package acp

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

// This opt-in test uses the locally patched CLI/adapter and the exact-tag
// upstream Code Mode host in the installed release. It never
// contacts a model or Cloudflare; the recorder implements the Worker callback
// contract through the real SessionHost ACP client.
func TestPinnedCodexProcessThroughGoClientAndLocalWorker(t *testing.T) {
	for _, mode := range []struct {
		name    string
		enabled bool
	}{{"direct", false}, {"code_mode", true}} {
		for _, testCase := range []struct {
			name                   string
			completionBeforeAnswer bool
			withoutCompletion      bool
			answer                 string
		}{
			{name: "answer_then_completion", answer: "accepted"},
			{name: "completion_then_answer", completionBeforeAnswer: true, answer: "accepted"},
			{name: "accepted_without_completion", withoutCompletion: true, answer: "accepted"},
			{name: "human_denial", answer: "declined"},
			{name: "human_cancel", answer: "cancelled"},
		} {
			t.Run(mode.name+"/"+testCase.name, func(t *testing.T) {
				runPinnedCodexProcessCase(t, testCase.completionBeforeAnswer, testCase.withoutCompletion, mode.enabled, testCase.answer, false)
			})
		}
	}
}

func TestPinnedCodexFormThroughGoClientAndLocalWorker(t *testing.T) {
	for _, mode := range []struct {
		name    string
		enabled bool
	}{{"direct", false}, {"code_mode", true}} {
		for _, answer := range []string{"accepted", "cancelled"} {
			t.Run(mode.name+"/"+answer, func(t *testing.T) {
				runPinnedCodexProcessCase(t, false, false, mode.enabled, answer, true)
			})
		}
	}
}

func runPinnedCodexProcessCase(t *testing.T, completionBeforeAnswer, withoutCompletion, useCodeMode bool, answer string, form bool) {
	adapter := os.Getenv("SAM_PINNED_CODEX_ADAPTER")
	codex := os.Getenv("SAM_PINNED_CODEX_CLI")
	fixtureScript := os.Getenv("SAM_PINNED_MCP_FIXTURE")
	if adapter == "" || codex == "" || fixtureScript == "" {
		t.Skip("set all three SAM_PINNED_* paths for the local pinned-process probe")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	fixture := exec.CommandContext(ctx, "node", fixtureScript)
	fixtureOut, err := fixture.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	fixture.Stderr = io.Discard
	if err := fixture.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = fixture.Process.Kill(); _ = fixture.Wait() }()
	fixtureLines := bufio.NewScanner(fixtureOut)
	if !fixtureLines.Scan() {
		t.Fatal("MCP fixture did not start")
	}
	var fixtureReady struct {
		Port int `json:"port"`
	}
	if err := json.Unmarshal(fixtureLines.Bytes(), &fixtureReady); err != nil || fixtureReady.Port == 0 {
		t.Fatal("MCP fixture did not provide a local port")
	}
	fixtureEvents := make(chan string, 16)
	go func() {
		for fixtureLines.Scan() {
			var event struct {
				Kind string `json:"kind"`
			}
			if json.Unmarshal(fixtureLines.Bytes(), &event) == nil {
				fixtureEvents <- event.Kind
			}
		}
	}()

	toolName := "request_remote_url"
	if form {
		toolName = "request_form"
	}
	var modelCalls atomic.Int32
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		var request struct {
			Model string `json:"model"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&request); err != nil {
			t.Errorf("decode provider request: %v", err)
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		// The pinned adapter generates a title after a completed turn. Keep that
		// auxiliary request separate from the main model continuation counter.
		if request.Model == "gpt-5.6-luna" {
			writeResponsesTurn(w, 1000, map[string]any{"type": "message", "role": "assistant", "id": "title-message",
				"content": []any{map[string]any{"type": "output_text", "text": `{"title":"Local fixture interaction"}`}}})
			return
		}
		if request.Model != "gpt-6.1-sol" {
			t.Errorf("expected exact Sol 6.1 model in provider request, got %q", request.Model)
			http.Error(w, "wrong model", http.StatusBadRequest)
			return
		}
		call := modelCalls.Add(1)
		item := map[string]any{"type": "message", "role": "assistant", "id": fmt.Sprintf("msg-%d", call),
			"content": []any{map[string]any{"type": "output_text", "text": "Done"}}}
		if call == 1 {
			if useCodeMode {
				item = map[string]any{"type": "custom_tool_call", "call_id": "safe-call", "name": "exec",
					"input": "const result = await tools.mcp__fixture__" + toolName + "({}); text(result);"}
			} else {
				item = map[string]any{"type": "function_call", "call_id": "safe-call", "namespace": "mcp__fixture",
					"name": toolName, "arguments": "{}"}
			}
		}
		writeResponsesTurn(w, int(call), item)
	}))
	defer model.Close()
	home := t.TempDir()
	modelURL, _ := url.Parse(model.URL)
	config := fmt.Sprintf("model = \"gpt-6.1-sol\"\napproval_policy = \"never\"\nsandbox_mode = \"danger-full-access\"\nmodel_provider = \"mock_provider\"\n[model_providers.mock_provider]\nname = \"Mock\"\nbase_url = \"%s/v1\"\nwire_api = \"responses\"\nenv_key = \"PROBE_API_KEY\"\nrequest_max_retries = 0\nstream_max_retries = 0\n", modelURL.String())
	if useCodeMode {
		config += "[features]\ncode_mode = true\ncode_mode_only = true\n"
	}
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(config), 0600); err != nil {
		t.Fatal(err)
	}

	recorder := newInteractionRecorder(t, http.StatusCreated)
	host, _ := newInteractionHost(recorder)
	if form {
		host.ConfigureAcpInteractions(testFormConfig())
	} else {
		host.ConfigureAcpInteractions(testURLConfig())
	}
	defer host.Stop()
	bin, binArgs := adapterCommand(adapter)
	stdin, stdout, stop := startACPAdapterProcess(ctx, t, "", []string{"CODEX_PATH=" + codex, "CODEX_HOME=" + home,
		"CODEX_API_KEY=probe-only", "PROBE_API_KEY=probe-only", "PROBE_MCP_TOKEN=probe-only"}, bin, binArgs...)
	defer stop()
	client := acpsdk.NewClientSideConnection(&sessionHostClient{host: host, interactionGeneration: host.interactionGeneration}, stdin, stdout)
	host.acpConn = client
	initialized, err := host.initializeACP(ctx, "openai-codex", 2*time.Second)
	if err != nil {
		t.Fatalf("ACP initialize: %v", err)
	}
	if initialized.AgentInfo == nil || initialized.AgentInfo.Version != "2.14.0-sam-c3.1" {
		t.Fatalf("ACP agent identity does not match patched build")
	}
	session, err := client.NewSession(ctx, acpsdk.NewSessionRequest{Cwd: home, McpServers: []acpsdk.McpServer{{Http: &acpsdk.McpServerHttpInline{
		Type: "http", Name: "fixture", Url: fmt.Sprintf("http://127.0.0.1:%d/mcp", fixtureReady.Port),
		Headers: []acpsdk.HttpHeader{{Name: "Authorization", Value: "Bearer probe-only"}},
	}}}})
	if err != nil {
		t.Fatalf("ACP new session: %v", err)
	}
	promptDone := make(chan error, 1)
	go func() {
		_, err := client.Prompt(ctx, acpsdk.PromptRequest{SessionId: session.SessionId,
			Prompt: []acpsdk.ContentBlock{acpsdk.TextBlock("Call the local fixture")}})
		promptDone <- err
	}()
	var created acpInteractionCreateRequest
	select {
	case created = <-recorder.creates:
	case err := <-promptDone:
		t.Fatalf("prompt ended before Worker receipt: %v", err)
	case <-ctx.Done():
		t.Fatal("no local Worker receipt")
	}
	if form {
		if created.Kind != "form" {
			t.Fatalf("interaction kind = %q", created.Kind)
		}
		hash := sha256.Sum256([]byte(answer))
		decision := AcpInteractionAnswerDecision{Kind: answer, AnswerHash: hex.EncodeToString(hash[:])}
		if answer == "accepted" {
			decision.Content = map[string]any{"response": "safe-canary"}
		}
		if status := host.ResolveAcpInteractionAnswer(created.InteractionID, created.Generation, decision); status != "consumed" {
			t.Fatalf("form answer = %q", status)
		}
		select {
		case err := <-promptDone:
			if err != nil {
				t.Fatalf("prompt: %v", err)
			}
		case <-ctx.Done():
			t.Fatal("form prompt did not continue")
		}
		if modelCalls.Load() < 2 {
			t.Fatal("no model continuation after form answer")
		}
		for _, want := range []string{"requested", answer} {
			select {
			case got := <-fixtureEvents:
				if got != want {
					t.Fatalf("fixture event = %q, want %q", got, want)
				}
			case <-ctx.Done():
				t.Fatal("form fixture result missing")
			}
		}
		if status := host.ResolveAcpInteractionAnswer(created.InteractionID, created.Generation, decision); status == "consumed" {
			t.Fatal("replayed form answer consumed")
		}
		return
	}
	if created.Kind != "url" {
		t.Fatalf("interaction kind = %q", created.Kind)
	}
	if status := host.ResolveAcpInteractionAnswer(created.InteractionID, "stale-generation",
		AcpInteractionAnswerDecision{Kind: "accepted", AnswerHash: strings.Repeat("a", 64)}); status != "stale_generation" {
		t.Fatalf("stale answer = %q", status)
	}
	completeFixture := func() {
		state := mustURLState(t, created.Detail.URL)
		form := url.Values{"state": {state}}
		response, err := http.PostForm(fmt.Sprintf("http://127.0.0.1:%d/complete", fixtureReady.Port), form)
		if err != nil {
			t.Fatal(err)
		}
		_ = response.Body.Close()
		if response.StatusCode != http.StatusOK {
			t.Fatalf("fixture completion status = %d", response.StatusCode)
		}
		select {
		case <-recorder.completions:
		case <-ctx.Done():
			var seen []string
			for {
				select {
				case event := <-fixtureEvents:
					seen = append(seen, event)
				default:
					t.Fatalf("completion callback missing; fixture events=%v", seen)
				}
			}
		}
	}
	notifyFixtureID := func(id string) {
		state := mustURLState(t, created.Detail.URL)
		request, err := http.NewRequestWithContext(ctx, http.MethodPost,
			fmt.Sprintf("http://127.0.0.1:%d/admin/notify-id", fixtureReady.Port),
			strings.NewReader(url.Values{"state": {state}, "elicitationId": {id}}.Encode()))
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Authorization", "Bearer probe-only")
		request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		_ = response.Body.Close()
		if response.StatusCode != http.StatusNoContent {
			t.Fatalf("fixture notification status = %d", response.StatusCode)
		}
	}
	if completionBeforeAnswer {
		completeFixture()
	}
	hash := sha256.Sum256([]byte(answer))
	decision := AcpInteractionAnswerDecision{Kind: answer, AnswerHash: hex.EncodeToString(hash[:])}
	if status := host.ResolveAcpInteractionAnswer(created.InteractionID, created.Generation, decision); status != "consumed" {
		t.Fatalf("answer = %q", status)
	}
	select {
	case err := <-promptDone:
		if err != nil {
			t.Fatalf("prompt: %v", err)
		}
	case <-ctx.Done():
		t.Fatal("prompt did not complete after answer")
	}
	if answer == "accepted" && !completionBeforeAnswer {
		// A human answer is not a remote-service completion. Check this before
		// triggering /complete so a premature callback cannot satisfy that wait.
		select {
		case <-recorder.completions:
			t.Fatal("accepted answer prematurely completed the remote service")
		case <-time.After(100 * time.Millisecond):
		}
	}
	if answer == "accepted" && !completionBeforeAnswer && !withoutCompletion {
		completeFixture()
	}
	wants := []string{"requested", "accepted", "service_completed", "completion_notified"}
	if withoutCompletion {
		wants = []string{"requested", "accepted"}
	}
	if answer == "declined" || answer == "cancelled" {
		wants = []string{"requested", answer}
	}
	if completionBeforeAnswer {
		wants = []string{"requested", "service_completed", "completion_notified", "accepted"}
	}
	for _, want := range wants {
		select {
		case got := <-fixtureEvents:
			if got != want {
				t.Fatalf("fixture event = %q, want %q", got, want)
			}
		case <-ctx.Done():
			t.Fatalf("fixture event %q missing", want)
		}
	}
	// Unknown IDs cannot complete an accepted request; a late notification after
	// denial/cancellation cannot revive one. These are real MCP notifications.
	if answer == "accepted" {
		notifyFixtureID("unknown-id")
	} else {
		notifyFixtureID(created.Detail.ElicitationID)
	}
	select {
	case event := <-fixtureEvents:
		if event != "test_notification" {
			t.Fatalf("fixture event = %q", event)
		}
	case <-ctx.Done():
		t.Fatal("test notification missing")
	}
	select {
	case <-recorder.completions:
		t.Fatal("unknown or stale completion reached Worker")
	case <-time.After(100 * time.Millisecond):
	}
	if status := host.ResolveAcpInteractionAnswer(created.InteractionID, created.Generation, decision); status == "consumed" {
		t.Fatal("replayed answer was consumed")
	}
	if answer == "accepted" && !withoutCompletion {
		state := mustURLState(t, created.Detail.URL)
		replay, err := http.NewRequestWithContext(ctx, http.MethodPost,
			fmt.Sprintf("http://127.0.0.1:%d/admin/replay", fixtureReady.Port),
			strings.NewReader(url.Values{"state": {state}}.Encode()))
		if err != nil {
			t.Fatal(err)
		}
		replay.Header.Set("Authorization", "Bearer probe-only")
		replay.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		response, err := http.DefaultClient.Do(replay)
		if err != nil {
			t.Fatal(err)
		}
		_ = response.Body.Close()
		if response.StatusCode != http.StatusNoContent {
			t.Fatalf("replay status = %d", response.StatusCode)
		}
		select {
		case event := <-fixtureEvents:
			if event != "completion_replayed" {
				t.Fatalf("fixture replay event = %q", event)
			}
		case <-ctx.Done():
			t.Fatal("fixture replay event missing")
		}
		select {
		case <-recorder.completions:
			t.Fatal("replayed completion reached Worker twice")
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func mustURLState(t *testing.T, raw string) string {
	t.Helper()
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Query().Get("state") == "" {
		t.Fatal("fixture URL has no state")
	}
	return parsed.Query().Get("state")
}
