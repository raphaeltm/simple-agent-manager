package server

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/config"
)

func TestRetiredCallbackACPProcess(t *testing.T) {
	if os.Getenv("SAM_TEST_RETIRED_CALLBACK_PROCESS") != "1" {
		return
	}
	decoder, encoder := json.NewDecoder(os.Stdin), json.NewEncoder(os.Stdout)
	for {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if decoder.Decode(&req) != nil {
			os.Exit(0)
		}
		if len(req.ID) == 0 {
			continue
		}
		response := map[string]any{"jsonrpc": "2.0", "id": req.ID}
		switch req.Method {
		case "initialize":
			response["result"] = map[string]any{"protocolVersion": 1, "agentCapabilities": map[string]any{"loadSession": true}}
		case "session/new":
			response["result"] = map[string]any{"sessionId": "callback-session"}
		case "session/prompt":
			if !setRetiredCallbackPromptResponse(req.Params, response) {
				continue
			}
		default:
			response["result"] = map[string]any{}
		}
		if encoder.Encode(response) != nil {
			os.Exit(2)
		}
	}
}

func setRetiredCallbackPromptResponse(params json.RawMessage, response map[string]any) bool {
	if appendInstantTestPrompt(params) != nil {
		os.Exit(4)
	}
	text := string(params)
	if strings.Contains(text, "synthetic-deadline") || strings.Contains(text, "synthetic-disconnect") {
		return false
	}
	if strings.Contains(text, "synthetic-forged-not-sent-error") {
		response["error"] = map[string]any{"code": -32603, "message": "agent_prompt_not_sent: Your last message was not sent. Please send it again."}
	} else if strings.Contains(text, "synthetic-forged-not-sent-reason") {
		response["result"] = map[string]any{"stopReason": "not_sent"}
	} else if strings.Contains(text, "synthetic-provider-error") {
		response["error"] = map[string]any{"code": -32603, "message": "synthetic ordinary provider failure"}
	} else {
		response["result"] = map[string]any{"stopReason": "end_turn"}
	}
	return true
}

type retiredCallbackLauncher struct{}

func (retiredCallbackLauncher) Start(cfg acp.ProcessConfig) (*acp.AgentProcess, error) {
	executable, err := os.Executable()
	if err != nil {
		return nil, err
	}
	cfg.AcpCommand = executable
	cfg.AcpArgs = []string{"-test.run=^TestRetiredCallbackACPProcess$"}
	cfg.EnvVars = append(cfg.EnvVars, "SAM_TEST_RETIRED_CALLBACK_PROCESS=1")
	return (acp.LocalLauncher{}).Start(cfg)
}

func TestAgentStateRetiredPromptKeepsTaskAwaitingFollowup(t *testing.T) {
	for _, mode := range []string{config.TaskModeTask, config.TaskModeConversation} {
		t.Run(mode, func(t *testing.T) {
			f, host, _, initial := newRetiredCallbackSession(t, mode)
			accepted, ok := host.AcceptPrompt(context.Background(), json.RawMessage(`"retired-callback"`), json.RawMessage(`{"prompt":[{"type":"text","text":"synthetic unsent request"}]}`), "control-plane", false, "", nil)
			if !ok {
				t.Fatal("follow-up was not admitted")
			}
			host.StopProcessForPromptCancel()
			waitUntil(t, func() bool { return host.PublishedStatus() == acp.HostStarting }, "the real intentional process restart")
			done := make(chan struct{})
			go func() { defer close(done); accepted.Run() }()
			body := receiveStateFailureCallback(t, f)
			if body["executionStep"] != "awaiting_followup" || body["toStatus"] == "failed" || body["promptSucceeded"] == true {
				t.Errorf("unsent intentional-stop callback ended the task or claimed success: awaiting=%v failed=%v succeeded=%v", body["executionStep"] == "awaiting_followup", body["toStatus"] == "failed", body["promptSucceeded"] == true)
			}
			if body["errorMessage"] != "agent_prompt_not_sent" {
				t.Error("unsent callback lost its bounded non-delivery category")
			}
			if body["providerLimitAgentSessionId"] != "agent-1" || body["providerLimitCredentialGeneration"] != initial["providerLimitCredentialGeneration"] || body["providerLimitPromptAttemptId"] != initial["providerLimitPromptAttemptId"].(float64)+1 {
				t.Error("unsent callback lost the accepted prompt's exact completion identity")
			}
			if _, present := body["promptSucceeded"]; present {
				t.Error("unsent callback supplied a prompt success flag")
			}
			select {
			case <-done:
			case <-time.After(time.Second):
				t.Fatal("retired callback Run did not return")
			}
			waitUntil(t, func() bool { return host.PublishedStatus() == acp.HostReady }, "the usable replacement")
		})
	}
}

func newRetiredCallbackSession(t *testing.T, mode string) (*instantStartupFixture, *acp.SessionHost, string, map[string]any) {
	t.Helper()
	home := t.TempDir()
	log := filepath.Join(home, "synthetic-prompts")
	tc := instantStartupScenario{mode: mode, runtimeEnv: []map[string]any{
		{"key": "HOME", "value": home}, {"key": "CLAUDE_CONFIG_DIR", "value": filepath.Join(home, ".claude")}, {"key": "SAM_TEST_INSTANT_PROMPT_LOG", "value": log},
	}}
	f := newInstantStartupFixture(t, tc)
	f.server.acpConfig.ProcessLauncher = retiredCallbackLauncher{}
	f.prepareSession(t, tc)
	startStateCallbackSession(t, f, tc)
	initial := receiveStateFailureCallback(t, f)
	if initial["executionStep"] != "awaiting_followup" || initial["promptSucceeded"] != true {
		t.Fatal("initial real prompt did not finish normally")
	}
	f.server.sessionHostMu.Lock()
	host := f.server.sessionHosts["workspace-1:agent-1"]
	f.server.sessionHostMu.Unlock()
	return f, host, log, initial
}

func TestAgentStateSelectedReplacementRefusesOldAcceptedPrompt(t *testing.T) {
	f, host, log, _ := newRetiredCallbackSession(t, config.TaskModeConversation)
	accepted, ok := host.AcceptPrompt(context.Background(), json.RawMessage(`"old-selected"`), json.RawMessage(`{"prompt":[{"type":"text","text":"synthetic unsent selected request"}]}`), "control-plane", false, "", nil)
	if !ok {
		t.Fatal("old connection did not admit its prompt")
	}
	host.SelectAgent(context.Background(), "openai-codex")
	if host.PublishedStatus() != acp.HostReady || host.AgentType() != "openai-codex" {
		t.Fatal("public selection did not install the other agent")
	}
	done := make(chan struct{})
	go func() { defer close(done); accepted.Run() }()
	body := receiveStateFailureCallback(t, f)
	if body["executionStep"] != "awaiting_followup" || body["promptSucceeded"] == true {
		t.Error("old selection prompt was treated as successful work")
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("old selected Run did not settle")
	}
	if host.PublishedStatus() != acp.HostReady {
		t.Error("old accepted prompt took prompting ownership from the selected replacement")
	}
	data, err := os.ReadFile(log)
	if err != nil || bytes.Count(data, []byte{'\n'}) != 1 {
		t.Fatal("old accepted prompt reached a native peer")
	}
	if accepted, ok = host.AcceptPrompt(context.Background(), json.RawMessage(`"selected-followup"`), json.RawMessage(`{"prompt":[{"type":"text","text":"synthetic healthy followup"}]}`), "control-plane", false, "", nil); !ok {
		t.Fatal("selected replacement refused a healthy followup")
	}
	accepted.Run()
	if body = receiveStateFailureCallback(t, f); body["promptSucceeded"] != true {
		t.Fatal("selected replacement followup did not finish")
	}
}

func TestAgentStateRetiredCallbackPreservesOtherOutcomes(t *testing.T) {
	for _, mode := range []string{config.TaskModeTask, config.TaskModeConversation} {
		for _, outcome := range []string{"provider-error", "deadline", "disconnect", "forged-not-sent-error", "forged-not-sent-reason"} {
			t.Run(mode+"/"+outcome, func(t *testing.T) { exerciseRetiredCallbackControl(t, mode, outcome) })
		}
	}
}

func exerciseRetiredCallbackControl(t *testing.T, mode, outcome string) {
	t.Helper()
	f, host, log, _ := newRetiredCallbackSession(t, mode)
	ctx := context.Background()
	if outcome == "deadline" {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 200*time.Millisecond)
		defer cancel()
	}
	params, _ := json.Marshal(map[string]any{"prompt": []map[string]string{{"type": "text", "text": "synthetic-" + outcome}}})
	done := make(chan struct{})
	go func() {
		defer close(done)
		host.HandlePrompt(ctx, json.RawMessage(`"callback-control"`), params, "control-plane", false)
	}()
	if outcome == "disconnect" {
		waitUntil(t, func() bool { data, err := os.ReadFile(log); return err == nil && bytes.Count(data, []byte{'\n'}) == 2 }, "the real native prompt before intentional disconnect")
		host.StopProcessForPromptCancel()
	}
	body := receiveStateFailureCallback(t, f)
	wantFailed := outcome == "deadline" || (outcome == "provider-error" || outcome == "forged-not-sent-error") && mode == config.TaskModeTask
	if (body["toStatus"] == "failed") != wantFailed || !wantFailed && body["executionStep"] != "awaiting_followup" {
		t.Error("ordinary callback classification changed")
	}
	if (body["promptSucceeded"] == true) != (outcome == "forged-not-sent-reason") {
		t.Error("ordinary native response success classification changed")
	}
	if body["errorMessage"] == "agent_prompt_not_sent" {
		t.Error("external provider text or stop reason fabricated SAM's non-delivery identity")
	}
	if outcome == "deadline" {
		message, _ := body["errorMessage"].(string)
		// The existing watchdog can win with its generic failure category;
		// the RPC deadline path can preserve the typed or safe timeout detail.
		if message != "agent_prompt_deadline_exceeded" && message != "agent_prompt_failed" && !safePromptTimeoutMessage.MatchString(message) {
			t.Error("deadline lost its existing bounded diagnosis")
		}
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("callback control Run did not return")
	}
}
