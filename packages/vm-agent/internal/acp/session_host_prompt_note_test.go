package acp

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func nativeNotePrompts(server *promptRetryFakeAgent) []string {
	server.mu.Lock()
	defer server.mu.Unlock()
	result := make([]string, len(server.requests))
	for i, request := range server.requests {
		result[i] = string(request)
	}
	return result
}

func TestPendingPromptNoteSurvivesAbortAndRepeatedSetup(t *testing.T) {
	host, peer := newPromptRetryTestHost(t, promptRetryScript{responses: []promptRetryResponse{{}, {}}})
	host.SetNextPromptNote("machine warning")
	host.SetNextPromptNote("")
	host.SetNextPromptNote("replacement must not erase the warning")
	accepted, ok := host.AcceptPrompt(context.Background(), json.RawMessage(`1`), promptRetryParams(), "control-plane", false, "refused-receipt", nil)
	if !ok {
		t.Fatal("fixture did not admit prompt")
	}
	accepted.Abort(errors.New("receipt claim refused"))
	if peer.RequestCount() != 0 {
		t.Fatal("aborted admission reached native ACP")
	}
	host.HandlePrompt(context.Background(), json.RawMessage(`2`), promptRetryParams(), "control-plane", false)
	host.HandlePrompt(context.Background(), json.RawMessage(`3`), promptRetryParams(), "control-plane", false)
	prompts := nativeNotePrompts(peer)
	if len(prompts) != 2 || !strings.Contains(prompts[0], "machine warning") || strings.Contains(prompts[0], "replacement must") || strings.Contains(prompts[1], "machine warning") {
		t.Fatalf("note must reach the first invoked prompt once: %v", prompts)
	}
}

func TestOptionalMachineNoteWaitsPastACommandButStartupInstructionsDoNot(t *testing.T) {
	for _, commands := range []bool{false, true} {
		t.Run(map[bool]string{false: "optional machine note", true: "startup instructions"}[commands], func(t *testing.T) {
			host, peer := newPromptRetryTestHost(t, promptRetryScript{responses: []promptRetryResponse{{}, {}}})
			host.SetNextPromptNote("pending instructions", commands)
			params := json.RawMessage(`{"prompt":[{"type":"text","text":"/status"}]}`)
			host.HandlePrompt(context.Background(), json.RawMessage(`1`), params, "control-plane", false)
			host.HandlePrompt(context.Background(), json.RawMessage(`2`), promptRetryParams(), "control-plane", false)
			prompts := nativeNotePrompts(peer)
			if len(prompts) != 2 || strings.Contains(prompts[0], "pending instructions") != commands || strings.Contains(prompts[1], "pending instructions") == commands {
				t.Fatalf("commands=%t: wrong note delivery: %v", commands, prompts)
			}
		})
	}
}
