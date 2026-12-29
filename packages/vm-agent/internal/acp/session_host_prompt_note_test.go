package acp

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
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

func TestEmptyPromptSetupLeavesRoomForTheFirstRealNote(t *testing.T) {
	for _, empty := range []string{"", " \n\t"} {
		t.Run(map[bool]string{true: "empty", false: "whitespace"}[empty == ""], func(t *testing.T) {
			host, peer := newPromptRetryTestHost(t, promptRetryScript{responses: []promptRetryResponse{{}}})
			host.SetNextPromptNote(empty, true)
			host.SetNextPromptNote("first real startup instructions", true)
			host.HandlePrompt(context.Background(), json.RawMessage(`1`), promptRetryParams(), "control-plane", false)
			prompts := nativeNotePrompts(peer)
			if len(prompts) != 1 || !strings.Contains(prompts[0], "first real startup instructions") {
				t.Fatalf("empty setup suppressed the real instructions: %v", prompts)
			}
		})
	}
}

func TestDuplicateStartupNoteCannotRearmWhileTheFirstPromptRuns(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	host, peer := newPromptRetryTestHost(t, promptRetryScript{responses: []promptRetryResponse{
		{beforeReply: func(*promptRetryFakeAgent) { close(entered); <-release }}, {},
	}})
	host.SetNextPromptNote("machine warning", true)
	done := make(chan struct{})
	go func() {
		defer close(done)
		host.HandlePrompt(context.Background(), json.RawMessage(`1`), promptRetryParams(), "control-plane", false)
	}()
	select {
	case <-entered:
	case <-time.After(time.Second):
		close(release)
		t.Fatal("first prompt never invoked")
	}
	host.SetNextPromptNote("duplicate startup warning", true)
	close(release)
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("first prompt did not finish")
	}
	host.HandlePrompt(context.Background(), json.RawMessage(`2`), promptRetryParams(), "control-plane", false)
	prompts := nativeNotePrompts(peer)
	if len(prompts) != 2 || !strings.Contains(prompts[0], "machine warning") || strings.Contains(prompts[1], "warning") {
		t.Fatalf("duplicate start rearmed its note: %v", prompts)
	}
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
			assertPendingNoteMirrors(t, host, commands)
		})
	}
}

type blockingPromptNoteReporter struct {
	*mockMessageReporter
	entered chan struct{}
	release chan struct{}
}

func (r *blockingPromptNoteReporter) Enqueue(message MessageReportEntry) error {
	if message.Content == "machine warning" {
		close(r.entered)
		<-r.release
	}
	return r.mockMessageReporter.Enqueue(message)
}

// Hold the existing startup-note mirror after consumption, before ACP invocation.
func TestDuplicateStartupNoteCannotRearmBetweenConsumptionAndInvocation(t *testing.T) {
	host, peer := newPromptRetryTestHost(t, promptRetryScript{responses: []promptRetryResponse{{}, {}}})
	reporter := &blockingPromptNoteReporter{mockMessageReporter: host.config.MessageReporter.(*mockMessageReporter), entered: make(chan struct{}), release: make(chan struct{})}
	host.config.MessageReporter = reporter
	defer func() {
		select {
		case <-reporter.release:
		default:
			close(reporter.release)
		}
	}()
	host.SetNextPromptNote("machine warning", true)
	accepted, ok := host.AcceptPrompt(context.Background(), json.RawMessage(`1`), promptRetryParams(), "control-plane", false, "first", nil)
	if !ok {
		t.Fatal("first prompt not admitted")
	}
	done := make(chan struct{})
	go func() { defer close(done); accepted.Run() }()
	select {
	case <-reporter.entered:
	case <-time.After(time.Second):
		t.Fatal("Run did not reach the startup-note mirror")
	}
	setup := make(chan struct{})
	go func() { host.SetNextPromptNote("duplicate startup warning", true); close(setup) }()
	select {
	case <-setup:
	case <-time.After(time.Second):
		close(reporter.release)
		<-setup
		<-done
		t.Fatal("startup setter must use prompt admission, independent of status publication")
	}
	close(reporter.release)
	<-done
	host.HandlePrompt(context.Background(), json.RawMessage(`2`), promptRetryParams(), "control-plane", false)
	prompts := nativeNotePrompts(peer)
	if len(prompts) != 2 || !strings.Contains(prompts[0], "machine warning") || strings.Contains(prompts[1], "warning") {
		t.Fatalf("duplicate setup rearmed note before status publication: %v", prompts)
	}
}

func TestFirstStartupInstructionsMayArriveAfterAdmission(t *testing.T) {
	for _, abort := range []bool{false, true} {
		t.Run(map[bool]string{false: "invoke", true: "abort"}[abort], func(t *testing.T) {
			host, peer := newPromptRetryTestHost(t, promptRetryScript{responses: []promptRetryResponse{{}, {}}})
			accepted, ok := host.AcceptPrompt(context.Background(), json.RawMessage(`1`), promptRetryParams(), "control-plane", false, "first", nil)
			if !ok {
				t.Fatal("first prompt not admitted")
			}
			host.SetNextPromptNote("late first startup instructions", true)
			if abort {
				accepted.Abort(errors.New("receipt refused"))
				host.HandlePrompt(context.Background(), json.RawMessage(`2`), promptRetryParams(), "control-plane", false)
			} else {
				accepted.Run()
			}
			host.HandlePrompt(context.Background(), json.RawMessage(`3`), promptRetryParams(), "control-plane", false)
			prompts := nativeNotePrompts(peer)
			if len(prompts) != 2 || !strings.Contains(prompts[0], "late first startup instructions") || strings.Contains(prompts[1], "late first startup instructions") {
				t.Fatalf("late setup must reach first invocation once: %v", prompts)
			}
		})
	}
}

func assertPendingNoteMirrors(t *testing.T, host *SessionHost, commands bool) {
	t.Helper()
	mirrors := 0
	for _, message := range host.config.MessageReporter.(*mockMessageReporter).Messages() {
		if message.Content == "pending instructions" {
			if message.Origin != OriginSystem {
				t.Fatal("startup mirror lost system origin")
			}
			mirrors++
		}
	}
	wantMirrors := 0
	if commands {
		wantMirrors = 1
	}
	if mirrors != wantMirrors {
		t.Fatalf("commands=%t mirrors=%d want=%d", commands, mirrors, wantMirrors)
	}
}
