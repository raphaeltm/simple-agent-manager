package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/persistence"
	"github.com/workspace/vm-agent/internal/resourcemon"
)

// rentedVM is the disk of a rented VM and the SAM it reports to. Each agent on it is a separate Server
// that shares nothing with the one before it but that disk.
type rentedVM struct {
	t       *testing.T
	dir     string
	control *httptest.Server
	store   *persistence.Store

	mu           sync.Mutex
	activities   []string             // what the chat's agent said it was doing
	settled      []agentRestartReport // the last word on each return of a chat
	settledAs    []settledActivity    // what the chat was doing, said with each of them
	deaf         int                  // answers "try later" to this many of them
	unknown      int                  // then refuses the agent's token for this many of them
	refuseGiveUp bool                 // answers "try later" to every report that a chat was given up
	reports      []string             // each settling report received, refused or not, in order
	refusalBody  string               // what SAM says with each refusal
	announced    int                  // restart-path reports that a chat is coming back
	failedTries  []int                // the attempts those reports said had failed, in order
	plainEnds    int                  // restart-path reports with no agentRestart: a return that ended
	endAnswers   []int                // statuses SAM answers those with, in order; then 200
	arrived      chan struct{}        // closed when the next settling report arrives, if set
	release      chan struct{}        // that report is answered once this is closed
}

// settledActivity is the activity a settling report travelled with.
type settledActivity struct {
	activity        string
	promptStartedAt *int64
}

// returnAnnounced says whether the restart path told SAM that a chat is coming back.
func (vm *rentedVM) returnAnnounced() bool {
	vm.mu.Lock()
	defer vm.mu.Unlock()
	return vm.announced > 0
}

// heardFailed says whether the restart path told SAM that the given attempt failed. Counting
// "recovering" in what SAM was told cannot say so: every agent start reports it, also the earlier
// agent's, and so does the report that a chat is coming back.
func (vm *rentedVM) heardFailed(attempt int) func() bool {
	return func() bool {
		vm.mu.Lock()
		defer vm.mu.Unlock()
		return slices.Contains(vm.failedTries, attempt)
	}
}

// told returns what SAM was told since the last call.
func (vm *rentedVM) told() string {
	vm.mu.Lock()
	defer vm.mu.Unlock()
	told := strings.Join(vm.activities, " ")
	vm.activities = nil
	return told
}

func newRentedVM(t *testing.T) *rentedVM {
	bin := t.TempDir()
	installACPAdapterFixtureShims(t, bin)
	vm := &rentedVM{t: t, dir: t.TempDir()}
	vm.control = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		answer := map[string]any{}
		var report struct {
			Activity        string
			PromptStartedAt *int64
			AgentRestart    *agentRestartReport
			RestartCount    *int // set by the agent host's own reports, never by the restart path
		}
		if strings.HasSuffix(r.URL.Path, "/activity") && json.NewDecoder(r.Body).Decode(&report) == nil {
			vm.mu.Lock()
			vm.activities = append(vm.activities, report.Activity)
			if report.RestartCount == nil {
				switch {
				case report.AgentRestart == nil:
					vm.plainEnds++
					if len(vm.endAnswers) > 0 {
						status := vm.endAnswers[0]
						vm.endAnswers = vm.endAnswers[1:]
						vm.mu.Unlock()
						w.WriteHeader(status)
						return
					}
				case report.Activity == "recovering":
					vm.announced++
					if report.AgentRestart.Attempt > 0 {
						vm.failedTries = append(vm.failedTries, report.AgentRestart.Attempt)
					}
				}
			}
			// As SAM decides (`handleAgentRestartReport`): a report that says the chat is back, or
			// "idle", settles its return.
			settled := report.AgentRestart != nil && (report.Activity == "idle" || report.AgentRestart.Restored)
			refusal := 0
			if settled {
				vm.reports = append(vm.reports, map[bool]string{true: "restored", false: "given up"}[report.AgentRestart.Restored])
			}
			switch {
			case settled && vm.refuseGiveUp && !report.AgentRestart.Restored:
				refusal = http.StatusServiceUnavailable
			case settled && vm.deaf > 0:
				vm.deaf--
				refusal = http.StatusServiceUnavailable
			case settled && vm.unknown > 0:
				vm.unknown--
				refusal = http.StatusUnauthorized
			case settled:
				vm.settled = append(vm.settled, *report.AgentRestart)
				vm.settledAs = append(vm.settledAs, settledActivity{report.Activity, report.PromptStartedAt})
			}
			body := vm.refusalBody
			arrived, release := vm.arrived, vm.release
			if settled {
				vm.arrived = nil
			}
			vm.mu.Unlock()
			if settled && arrived != nil {
				close(arrived)
				<-release
			}
			if refusal != 0 {
				w.WriteHeader(refusal)
				_, _ = w.Write([]byte(body))
				return
			}
		}
		if strings.HasSuffix(r.URL.Path, "/agent-key") {
			answer = map[string]any{"apiKey": "test-only", "credentialKind": "api-key", "credentialSource": "user", "credentialReference": "cc_credentials:provider-1", "credentialGeneration": 1, "credentialProvider": "anthropic", "providerMode": "direct"}
		}
		if strings.HasSuffix(r.URL.Path, "/runtime-assets") {
			answer = map[string]any{"workspaceId": "ws", "envVars": []any{}, "files": []any{}}
		}
		_ = json.NewEncoder(w).Encode(answer)
	}))
	t.Cleanup(vm.control.Close)
	return vm
}

// startAgent is a new agent process on the VM. agent says how the coding agent behaves.
func (vm *rentedVM) startAgent(agent string) *Server {
	vm.t.Helper()
	if vm.store != nil {
		_ = vm.store.Close()
	}
	s, _ := newMcpTestServer(vm.t)
	_ = s.store.Close()
	store, err := persistence.Open(filepath.Join(vm.dir, "state.db"))
	if err != nil {
		vm.t.Fatal(err)
	}
	vm.t.Cleanup(func() { _ = store.Close() })
	if err := store.SetCallbackTokenEncryptionSecret("node-secret"); err != nil {
		vm.t.Fatal(err)
	}
	s.sessionManager = auth.NewSessionManager("session", false, time.Hour)
	vm.store, s.store = store, store
	validator, key := newWorkspaceCreateJWTValidator(vm.t, "node-test")
	s.jwtValidator, nodeTestKeys[s] = validator, key
	s.executionRuntimeID = "runtime-" + strconv.FormatInt(time.Now().UnixNano(), 36) // a new one per process, as in production
	s.config.Role, s.config.PersistenceDBPath, s.config.ControlPlaneURL = config.RoleWorkspace, filepath.Join(vm.dir, "state.db"), vm.control.URL
	s.acpConfig = acp.GatewayConfig{ControlPlaneURL: vm.control.URL, CallbackToken: "test-token", NodeID: "node-test", ContainerWorkDir: vm.dir,
		ProcessLauncher: providerLimitFixtureLauncher{json.RawMessage(agent)}, SettingsResolved: true}
	// The VM's disk is removed after this. A start that the stop cuts off ends its turn on record from
	// its own goroutine, when the stop has returned already. beginEndingAgents waits for a record being
	// written. After it that goroutine writes none: turns stay as they are, and a chat that is gone is
	// not saved.
	vm.t.Cleanup(func() {
		s.stopSessionHostsForWorkspace("ws")
		s.agentSessions.RemoveWorkspace("ws")
		s.beginEndingAgents()
	})
	return s
}

// startChat goes through the request SAM starts a chat with.
func (vm *rentedVM) startChat(s *Server, id string) {
	vm.t.Helper()
	s.upsertWorkspaceRuntime("ws", "owner/repo", "main", "running", "token", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "chat"})
	if _, _, err := s.agentSessions.CreateRouted("ws", id, "", "", "project", "chat"); err != nil {
		vm.t.Fatal(err)
	}
	if err := s.store.InsertTab(persistence.Tab{ID: id, WorkspaceID: "ws", Type: "chat"}); err != nil {
		vm.t.Fatal(err)
	}
	w := nodeManagementPOST(vm.t, s, s.handleStartAgentSession, "ws", id, "/", map[string]any{"agentType": "claude-code", "initialPrompt": "begin"})
	if w.Code != http.StatusAccepted {
		vm.t.Fatalf("start: %d %s", w.Code, w.Body)
	}
}

func (vm *rentedVM) record(s *Server, id string) rememberedSession {
	remembered, _ := s.readRememberedSession(rememberedSessionName(id))
	return remembered
}

// listed is what SAM reads to decide whether a chat still has its agent.
func (vm *rentedVM) listed(s *Server, id string) string {
	vm.t.Helper()
	w := nodeManagementPOST(vm.t, s, s.handleListAgentSessions, "ws", id, "/", nil)
	var body struct {
		Sessions []struct{ ID, HostStatus string }
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		vm.t.Fatalf("%v: %s", err, w.Body)
	}
	for _, session := range body.Sessions {
		if session.ID == id {
			return session.HostStatus
		}
	}
	return "absent"
}

func (vm *rentedVM) prompt(s *Server, id, delivery string) int {
	return nodeManagementPOST(vm.t, s, s.handleSendPrompt, "ws", id, "/", map[string]any{
		"prompt": "go on", "messageId": "message-" + delivery, "deliveryId": delivery, "protocolVersion": vmExecutionProtocolVersion}).Code
}

func (vm *rentedVM) answered(s *Server, id, delivery string) func() bool {
	return func() bool {
		receipt, err := s.store.GetPromptDelivery("ws", id, delivery, s.executionRuntimeID)
		return err == nil && receipt.State == persistence.PromptReceiptCompleted
	}
}

// The agent of a rented VM restarts while a chat is in the middle of its work.
func TestAgentRestartOnARentedVMKeepsItsChats(t *testing.T) {
	for name, end := range map[string]func(*Server){
		"killed": func(*Server) {}, "clean restart": (*Server).StopAllWorkspacesAndSessions,
	} {
		t.Run(name, func(t *testing.T) {
			vm := newRentedVM(t)
			before := vm.startAgent("hang")
			vm.startChat(before, "session")
			waitUntil(t, func() bool { return vm.listed(before, "session") == "prompting" }, "the first turn")
			end(before)
			// Whatever the old process still says in its last moments is not the end of the work.
			if vm.record(before, "session").TurnStartedAt == 0 {
				t.Fatal("the cut-off turn was recorded as finished")
			}

			after := vm.startAgent("success")
			ready := after.BeginSystemProvisioning()
			after.ResumeRememberedSessions()
			if status := vm.listed(after, "session"); status != "starting" {
				t.Fatalf("SAM reads %q before host setup is done", status)
			}
			if runtime := after.workspaces["ws"]; runtime.Status != "running" || runtime.CallbackToken != "token" {
				t.Fatalf("workspace came back as %+v", runtime)
			}
			if code := vm.prompt(after, "session", "early"); code != http.StatusNotFound {
				t.Fatalf("a prompt SAM has to send again was answered %d", code)
			}
			time.Sleep(50 * time.Millisecond)
			if after.sessionHosts["ws:session"] != nil {
				t.Fatal("the coding agent was started before host setup was done")
			}
			ready(nil)
			waitUntil(t, func() bool { return vm.listed(after, "session") == "ready" }, "the chat")
			if session, _ := after.agentSessions.Get("ws", "session"); session.AcpSessionID != "fixture-provider-session" {
				t.Fatalf("another conversation: %+v", session)
			}
			if code := vm.prompt(after, "session", "early"); code != http.StatusAccepted {
				t.Fatalf("prompt after the restart: %d", code)
			}
			waitUntil(t, vm.answered(after, "session", "early"), "the answer")
			waitUntil(t, func() bool { return vm.record(after, "session").TurnStartedAt == 0 }, "the end of the turn on record")
		})
	}
}

// The first message of a chat is lost as well when the restart comes while its coding agent is still
// starting. SAM is told of that turn, so that it can continue it.
func TestARestartDuringTheFirstStartReportsTheFirstTurn(t *testing.T) {
	delay := sessionResumeDelay
	sessionResumeDelay = 0
	defer func() { sessionResumeDelay = delay }()
	vm := newRentedVM(t)
	before := vm.startAgent("hangnew")
	before.acpConfig.NewSessionTimeoutMs = 500 // the old process gives up soon, as it would on its way out
	vm.startChat(before, "session")
	waitUntil(t, func() bool { return vm.record(before, "session").TurnStartedAt != 0 }, "the first turn on record")
	turn := vm.record(before, "session").TurnStartedAt
	if status := vm.listed(before, "session"); status == "prompting" || status == "ready" {
		t.Fatalf("the agent got past its start: %q", status)
	}
	vm.told()
	before.StopAllWorkspacesAndSessions() // the stop of a restart; a kill leaves the same record
	time.Sleep(time.Second)               // past the old process's failed start
	if vm.record(before, "session").TurnStartedAt != turn {
		t.Fatal("the stop took the first turn for finished")
	}
	if told := vm.told(); strings.Contains(told, "error") {
		t.Fatalf("the old process ended the chat on its way out: SAM was told %q", told)
	}
	before.eventMu.Lock()
	for _, event := range before.nodeEvents {
		if event.Type == "agent_session.start_failed" {
			t.Errorf("the old process recorded the cut-short start as failed: %+v", event)
		}
	}
	before.eventMu.Unlock()

	after := vm.startAgent("success")
	resumeAndWait(t, after)
	waitUntil(t, func() bool {
		vm.mu.Lock()
		defer vm.mu.Unlock()
		for _, report := range vm.settled {
			if report.CutOffTurn == turn {
				return true
			}
		}
		return false
	}, "the first turn reported as cut off")
}

// A chat whose conversation cannot be opened is worked in again without its history.
func TestAChatThatCannotBeReopenedStartsAnew(t *testing.T) {
	delay := sessionResumeDelay
	sessionResumeDelay = 0
	defer func() { sessionResumeDelay = delay }()
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	vm.startChat(before, "session")
	waitUntil(t, func() bool { return vm.record(before, "session").Conversation != "" }, "the conversation")

	after := vm.startAgent("lost")
	original := restoreResumedSessionAgent
	defer func() { restoreResumedSessionAgent = original }()
	var tries atomic.Int32
	restoreResumedSessionAgent = func(ctx context.Context, host *acp.SessionHost, agentType, conversation, attempt string) error {
		tries.Add(1)
		return original(ctx, host, agentType, conversation, attempt)
	}
	resumeAndWait(t, after)
	time.Sleep(50 * time.Millisecond) // reports travel beside the work
	if told := vm.told(); strings.Contains(told, "error") || !strings.HasSuffix(told, "idle") {
		t.Errorf("SAM ends a chat that reports an error, and was told %q", told)
	}
	if tries.Load() != sessionResumeAttempts-1 {
		t.Errorf("tried the old conversation %d times", tries.Load())
	}
	if got := vm.record(after, "session").Conversation; got != "fixture-new-session" {
		t.Errorf("conversation on record: %q", got)
	}
	if code := vm.prompt(after, "session", "next"); code != http.StatusAccepted {
		t.Fatalf("prompt: %d", code)
	}
	waitUntil(t, vm.answered(after, "session", "next"), "the answer")
}

// A chat whose coding agent hangs on its way back keeps neither the agent nor the chat beside it
// waiting: the other chat comes back and answers while the first is still listed as starting.
func TestAChatThatHangsOnItsWayBackDoesNotHoldUpAnother(t *testing.T) {
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	for _, id := range []string{"first", "second"} { // the hanging chat comes first in the directory
		vm.startChat(before, id)
		waitUntil(t, func() bool { return vm.record(before, id).Conversation != "" && vm.listed(before, id) == "ready" }, id)
	}

	after := vm.startAgent("success")
	original := restoreResumedSessionAgent
	release := make(chan struct{})
	var held atomic.Bool
	defer func() { restoreResumedSessionAgent = original }()
	restoreResumedSessionAgent = func(ctx context.Context, host *acp.SessionHost, agentType, conversation, attempt string) error {
		after.sessionHostMu.Lock()
		stuck := after.sessionHosts["ws:first"] == host
		after.sessionHostMu.Unlock()
		if stuck {
			held.Store(true)
			select {
			case <-release:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		return original(ctx, host, agentType, conversation, attempt)
	}
	// It runs before HTTP is served, so it must return while a chat is still on its way back.
	returned := make(chan struct{})
	go func() { after.ResumeRememberedSessions(); close(returned) }()
	select {
	case <-returned:
	case <-time.After(10 * time.Second):
		close(release)
		t.Fatal("the agent waits for a chat to come back before it serves anything")
	}
	waitUntil(t, func() bool { return held.Load() && vm.listed(after, "second") == "ready" }, "the other chat")
	if code := vm.prompt(after, "second", "next"); code != http.StatusAccepted {
		t.Fatalf("prompt: %d", code)
	}
	waitUntil(t, vm.answered(after, "second", "next"), "the other chat's answer")
	if status := vm.listed(after, "first"); status != "starting" {
		t.Fatalf("the hanging chat is listed as %q", status)
	}

	close(release)
	waitUntil(t, func() bool { return vm.listed(after, "first") == "ready" }, "the hanging chat")
}

// When every attempt failed SAM may read that the agent is gone, and the next prompt tries again.
func TestAPromptStartsAChatThatWasGivenUp(t *testing.T) {
	delay, restore, start := sessionResumeDelay, restoreResumedSessionAgent, startResumedSessionAgent
	sessionResumeDelay = 0
	defer func() {
		sessionResumeDelay, restoreResumedSessionAgent, startResumedSessionAgent = delay, restore, start
	}()
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	vm.startChat(before, "session")
	waitUntil(t, func() bool { return vm.record(before, "session").Conversation != "" }, "the conversation")

	after := vm.startAgent("success")
	broken := errors.New("no network")
	var attempts atomic.Int32
	restoreResumedSessionAgent = func(context.Context, *acp.SessionHost, string, string, string) error { attempts.Add(1); return broken }
	startResumedSessionAgent = func(context.Context, *acp.SessionHost, string) error { attempts.Add(1); return broken }
	resumeAndWait(t, after)
	if attempts.Load() != sessionResumeAttempts || vm.listed(after, "session") != "" {
		t.Fatalf("%d attempts, listed as %q", attempts.Load(), vm.listed(after, "session"))
	}
	if len(vm.settled) != 1 || vm.settled[0].Restored || vm.settled[0].Attempt != sessionResumeAttempts || vm.settled[0].Error != "no network" {
		t.Errorf("SAM shows why from %+v", vm.settled)
	}
	time.Sleep(50 * time.Millisecond) // reports travel beside the work
	if told := vm.told(); strings.Contains(told, "error") {
		t.Errorf("SAM ends a chat that reports an error, and was told %q", told)
	}
	// A prompt tries again and fails too. It names the same return, so the chat is told once.
	attempts.Store(0)
	after.resumeForPrompt("ws", "session")
	waitForResumes(t, after)
	vm.mu.Lock()
	if len(vm.settled) != 2 || vm.settled[1].Restored || vm.settled[1].StartedAt != vm.settled[0].StartedAt {
		t.Errorf("two tries that failed name different returns: %+v", vm.settled)
	}
	vm.mu.Unlock()
	// SAM repeats the prompt while the agent starts, and that must not start a second one.
	attempts.Store(0)
	release := make(chan struct{})
	startResumedSessionAgent = start
	restoreResumedSessionAgent = func(ctx context.Context, host *acp.SessionHost, agentType, conversation, attempt string) error {
		attempts.Add(1)
		<-release
		return restore(ctx, host, agentType, conversation, attempt)
	}
	for range 3 {
		if code := vm.prompt(after, "session", "next"); code != http.StatusNotFound && code != http.StatusConflict {
			t.Errorf("prompt while the agent starts: %d", code)
		}
		waitUntil(t, func() bool { return attempts.Load() > 0 }, "a start")
		after.resumeForPrompt("ws", "session") // whatever the prompt found: a host is there by now
	}
	time.Sleep(20 * time.Millisecond)
	if attempts.Load() != 1 {
		t.Errorf("%d starts at the same time", attempts.Load())
	}
	close(release)
	waitUntil(t, func() bool {
		return vm.prompt(after, "session", "next") == http.StatusOK || vm.answered(after, "session", "next")()
	}, "the answer")
}

func TestOnlyChatsThatAreStillWantedComeBack(t *testing.T) {
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	for _, id := range []string{"session", "stopped", "garbled"} {
		vm.startChat(before, id)
		waitUntil(t, func() bool { return vm.record(before, id).Conversation != "" && vm.listed(before, id) == "ready" }, id)
	}
	if w := nodeManagementPOST(t, before, before.handleStopAgentSession, "ws", "stopped", "/", nil); w.Code != http.StatusOK {
		t.Fatalf("stop: %d %s", w.Code, w.Body)
	}
	file := func(id string) string {
		return filepath.Join(before.rememberedSessionsDir(), rememberedSessionName(id))
	}
	if _, err := os.Stat(file("stopped")); !os.IsNotExist(err) {
		t.Errorf("the settings of a stopped chat were kept: %v", err)
	}
	if err := os.WriteFile(file("garbled"), []byte(`{"WorkspaceID":`), 0o600); err != nil {
		t.Fatal(err)
	}
	// Its workspace was deleted by an agent that knew nothing about these files.
	if err := before.writeRememberedSession(rememberedSession{WorkspaceID: "deleted", SessionID: "orphan", AgentType: "claude-code", Status: agentsessions.StatusRunning}); err != nil {
		t.Fatal(err)
	}

	after := vm.startAgent("success")
	resumeAndWait(t, after)
	for id, want := range map[string]string{"session": "ready", "stopped": "absent", "garbled": "absent", "orphan": "absent"} {
		if got := vm.listed(after, id); got != want {
			t.Errorf("%s is listed as %q", id, got)
		}
	}
	if names := after.rememberedSessionNames(); len(names) != 1 || names[0] != "session.json" {
		t.Errorf("kept %v", names)
	}
	if after.workspaces["deleted"] != nil {
		t.Error("a deleted workspace came back")
	}

	// The workspace goes, and a late word from its coding agent must not bring the file back.
	remembered := vm.record(after, "session")
	after.removeWorkspaceRuntime("ws")
	after.rememberedSessionsMu.Lock()
	after.saveRememberedSession(remembered)
	after.rememberedSessionsMu.Unlock()
	if names := after.rememberedSessionNames(); len(names) != 0 {
		t.Errorf("kept %v for a workspace that is gone", names)
	}
}

// Nothing kept for a chat outlives it: not a file this agent cannot read, nor a write that the end
// of the previous agent cut off.
func TestNothingOfAStoppedChatStays(t *testing.T) {
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	for _, id := range []string{"session", "unreadable"} {
		vm.startChat(before, id)
		waitUntil(t, func() bool { return vm.record(before, id).Conversation != "" && vm.listed(before, id) == "ready" }, id)
	}
	file := func(id string) string {
		return filepath.Join(before.rememberedSessionsDir(), rememberedSessionName(id))
	}
	// A directory in its place cannot be read as a file, and is not a syntax error either.
	if err := os.Remove(file("unreadable")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(file("unreadable"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file("unreadable")+".tmp", []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if w := nodeManagementPOST(t, before, before.handleStopAgentSession, "ws", "unreadable", "/", nil); w.Code != http.StatusOK {
		t.Fatalf("stop: %d %s", w.Code, w.Body)
	}
	for _, path := range []string{file("unreadable"), file("unreadable") + ".tmp"} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Errorf("%s outlived its chat: %v", filepath.Base(path), err)
		}
	}

	// The previous agent ended between writing a record and putting it in place, for a chat that
	// is not written again.
	if err := os.WriteFile(file("gone")+".tmp", []byte(`{"WorkspaceID":`), 0o600); err != nil {
		t.Fatal(err)
	}
	after := vm.startAgent("success")
	resumeAndWait(t, after)
	if _, err := os.Stat(file("gone") + ".tmp"); !os.IsNotExist(err) {
		t.Errorf("an unfinished write outlived the agent that made it: %v", err)
	}
	if got := vm.listed(after, "session"); got != "ready" {
		t.Errorf("the other chat is %q", got)
	}
}

// What is kept for a chat holds no credential, and some people put a key into the address of their
// model endpoint.
func TestAChatWhoseEndpointAddressCarriesAKeyIsNotKept(t *testing.T) {
	vm := newRentedVM(t)
	s := vm.startAgent("success")
	s.upsertWorkspaceRuntime("ws", "owner/repo", "main", "running", "token", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "chat"})
	for id, address := range map[string]string{
		"plain":    "https://models.example/v1",
		"password": "https://user:secret@models.example/v1",
		"query":    "https://models.example/v1?api-key=secret",
	} {
		if _, _, err := s.agentSessions.CreateRouted("ws", id, "", "", "project", "chat"); err != nil {
			t.Fatal(err)
		}
		w := nodeManagementPOST(t, s, s.handleStartAgentSession, "ws", id, "/", map[string]any{
			"agentType": "claude-code", "initialPrompt": "begin", "opencodeProvider": "custom", "opencodeBaseUrl": address,
		})
		if w.Code != http.StatusAccepted {
			t.Fatalf("start %s: %d %s", id, w.Code, w.Body)
		}
	}
	waitUntil(t, func() bool { return vm.record(s, "plain").Profile.OpencodeBaseURL != "" }, "the plain chat to be kept")
	if names := s.rememberedSessionNames(); len(names) != 1 || names[0] != "plain.json" {
		t.Errorf("kept %v", names)
	}
	body, err := os.ReadFile(filepath.Join(s.rememberedSessionsDir(), "plain.json"))
	if err != nil || strings.Contains(string(body), "secret") {
		t.Errorf("record: %v %s", err, body)
	}
	// The owner can see why, and the event quotes no credential.
	notKept := map[string]bool{}
	s.eventMu.Lock()
	for _, event := range s.nodeEvents {
		if event.Type == "agent_session.not_kept" {
			notKept[fmt.Sprint(event.Detail["sessionId"])] = true
			if strings.Contains(event.Message+fmt.Sprint(event.Detail), "secret") {
				t.Errorf("the event quotes the credential: %+v", event)
			}
		}
	}
	s.eventMu.Unlock()
	if len(notKept) != 2 || !notKept["password"] || !notKept["query"] {
		t.Errorf("chats shown as not kept: %v", notKept)
	}
	// The first turn's end is the kept chat's last write; the state directory is removed after the test.
	waitUntil(t, func() bool { return vm.record(s, "plain").TurnStartedAt == 0 }, "the kept chat's first turn to end")
}

// The owner stops the chat, or puts it to sleep, while it is on its way back. It stays as the owner
// left it.
func TestAChatStoppedDuringItsReturnStaysStopped(t *testing.T) {
	for name, c := range map[string]struct {
		handler  func(*Server) http.HandlerFunc
		want     agentsessions.Status
		setupErr error // host setup fails after the owner's action
	}{
		"stopped":                             {func(s *Server) http.HandlerFunc { return s.handleStopAgentSession }, agentsessions.StatusStopped, nil},
		"put to sleep":                        {func(s *Server) http.HandlerFunc { return s.handleSuspendAgentSession }, agentsessions.StatusSuspended, nil},
		"stopped, then host setup fails":      {func(s *Server) http.HandlerFunc { return s.handleStopAgentSession }, agentsessions.StatusStopped, errors.New("docker did not come back")},
		"put to sleep, then host setup fails": {func(s *Server) http.HandlerFunc { return s.handleSuspendAgentSession }, agentsessions.StatusSuspended, errors.New("docker did not come back")},
	} {
		t.Run(name, func(t *testing.T) {
			vm := newRentedVM(t)
			before := vm.startAgent("success")
			vm.startChat(before, "session")
			waitUntil(t, func() bool { return vm.listed(before, "session") == "ready" }, "the chat")

			after := vm.startAgent("success")
			ready := after.BeginSystemProvisioning()
			after.ResumeRememberedSessions()
			// The owner acts once SAM has heard that the chat is coming back. The first agent's own
			// start also reports "recovering", so only the restart path's announcement counts.
			waitUntil(t, vm.returnAnnounced, "the return to be announced")
			if w := nodeManagementPOST(t, after, c.handler(after), "ws", "session", "/", nil); w.Code != http.StatusOK {
				t.Fatalf("%s: %d %s", name, w.Code, w.Body)
			}
			ready(c.setupErr)
			waitUntil(t, func() bool {
				after.sessionHostMu.Lock()
				defer after.sessionHostMu.Unlock()
				return len(after.resumingSessions) == 0
			}, "the chat to be settled")
			session, _ := after.agentSessions.Get("ws", "session")
			if session.Status != c.want || after.sessionHosts["ws:session"] != nil {
				t.Errorf("the chat runs again: %+v", session)
			}
			if c.want == agentsessions.StatusSuspended && vm.record(after, "session").Status != c.want {
				t.Errorf("on record as %q", vm.record(after, "session").Status)
			}
			// SAM was told the chat is coming back; it hears that it is not, and not that its agent
			// could not be started.
			waitForResumes(t, after)
			vm.mu.Lock()
			defer vm.mu.Unlock()
			if vm.plainEnds != 1 {
				t.Errorf("SAM was told %d times that the chat is no longer coming back", vm.plainEnds)
			}
			if len(vm.settled) != 0 || len(vm.reports) != 0 {
				t.Errorf("SAM settled the return: %+v %v", vm.settled, vm.reports)
			}
		})
	}
}

// SAM continues a turn that a restart cut off, so it has to hear of each one, once, and of how many
// there were since the agent last finished one.
func TestSAMHearsOfTheTurnARestartCutOff(t *testing.T) {
	delay := sessionResumeDelay
	sessionResumeDelay = time.Millisecond
	defer func() { sessionResumeDelay = delay }()
	vm := newRentedVM(t)
	next := func(agent string) (*Server, agentRestartReport) {
		s := vm.startAgent(agent)
		resumeAndWait(t, s)
		vm.mu.Lock()
		defer vm.mu.Unlock()
		if len(vm.settled) != 1 || !vm.settled[0].Restored {
			t.Fatalf("SAM heard that the chat is back: %+v", vm.settled)
		}
		report := vm.settled[0]
		vm.settled = nil
		return s, report
	}
	turn := func(s *Server, delivery string) int64 {
		if code := vm.prompt(s, "session", delivery); code != http.StatusAccepted {
			t.Fatalf("prompt %s: %d", delivery, code)
		}
		waitUntil(t, func() bool { return vm.record(s, "session").TurnStartedAt != 0 }, "the turn")
		return vm.record(s, "session").TurnStartedAt
	}

	s := vm.startAgent("hang")
	vm.startChat(s, "session")
	waitUntil(t, func() bool { return vm.listed(s, "session") == "prompting" }, "the first turn")
	first := vm.record(s, "session").TurnStartedAt
	vm.deaf = 2 // SAM is updated at that moment
	s, report := next("hang")
	if report.CutOffTurn != first || len(report.CutOffTurns) != 1 {
		t.Fatalf("first turn %d: %+v", first, report)
	}
	if vm.record(s, "session").UnreportedCutOff != 0 {
		t.Error("a turn SAM knows about is still to be reported")
	}

	second := turn(s, "second")
	s, report = next(`{"code":-32603,"message":"Internal error","data":{"message":"ordinary provider failure"}}`)
	if report.CutOffTurn != second || len(report.CutOffTurns) != 2 {
		t.Fatalf("second turn %d: %+v", second, report)
	}
	// SAM continues the work with a prompt of its own. The message the restart cut off is never
	// given to the new coding agent, however often it is delivered again.
	if code := vm.prompt(s, "session", "second"); code == http.StatusAccepted {
		t.Errorf("the cut-off message was taken again: %d", code)
	}
	if receipt, err := s.store.GetPromptDelivery("ws", "session", "second", s.executionRuntimeID); err != nil || receipt.State != persistence.PromptReceiptAmbiguous {
		t.Errorf("the cut-off message: %+v %v", receipt, err)
	}
	if vm.record(s, "session").TurnStartedAt != 0 || vm.listed(s, "session") != "ready" {
		t.Error("the cut-off message started a turn")
	}

	// The next turn fails by itself: nothing to continue, and the count does not start over.
	if code := vm.prompt(s, "session", "failing"); code != http.StatusAccepted {
		t.Fatalf("prompt: %d", code)
	}
	waitUntil(t, func() bool {
		receipt, err := s.store.GetPromptDelivery("ws", "session", "failing", s.executionRuntimeID)
		return err == nil && receipt.CompletedAt != nil && vm.record(s, "session").TurnStartedAt == 0
	}, "the failure")
	s, report = next("success")
	if report.CutOffTurn != 0 || len(report.CutOffTurns) != 2 {
		t.Fatalf("an idle chat: %+v", report)
	}

	// One finished turn and the count starts over.
	if code := vm.prompt(s, "session", "third"); code != http.StatusAccepted {
		t.Fatalf("prompt: %d", code)
	}
	waitUntil(t, vm.answered(s, "session", "third"), "the answer")
	waitUntil(t, func() bool { return len(vm.record(s, "session").CutOffTurns) == 0 }, "the count to start over")
	if _, report = next("success"); report.CutOffTurn != 0 || len(report.CutOffTurns) != 0 {
		t.Fatalf("after a finished turn: %+v", report)
	}
}

// A browser or a prompt may bring the chat's agent up while an attempt waits for its next try. That
// agent and the turn it runs are the chat's now: no later attempt starts it again or calls the turn
// cut off.
func TestARetryLeavesAnAgentThatCameUpAlone(t *testing.T) {
	delay, restore := sessionResumeDelay, restoreResumedSessionAgent
	sessionResumeDelay = 3 * time.Second
	defer func() { sessionResumeDelay, restoreResumedSessionAgent = delay, restore }()
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	vm.startChat(before, "session")
	waitUntil(t, func() bool {
		return vm.record(before, "session").Conversation != "" && vm.listed(before, "session") == "ready"
	}, "the chat")

	after := vm.startAgent("hang")
	var tries atomic.Int32
	// The first attempt is held while it starts the chat's agent, so the test sees the host it made
	// before that attempt fails.
	starting, failFirst := make(chan *acp.SessionHost, 1), make(chan struct{})
	releaseFirst := sync.OnceFunc(func() { close(failFirst) })
	t.Cleanup(releaseFirst)
	restoreResumedSessionAgent = func(ctx context.Context, host *acp.SessionHost, agentType, conversation, attempt string) error {
		if tries.Add(1) == 1 {
			starting <- host
			<-failFirst
			return errors.New("network not up yet")
		}
		return restore(ctx, host, agentType, conversation, attempt)
	}
	after.ResumeRememberedSessions()
	var host *acp.SessionHost
	select {
	case host = <-starting:
	case <-time.After(5 * time.Second):
		t.Fatal("the first attempt never started the chat's agent")
	}
	after.sessionHostMu.Lock()
	registered := after.sessionHosts["ws:session"]
	after.sessionHostMu.Unlock()
	if host == nil || registered != host {
		t.Fatal("the first attempt starts an agent that is not the chat's")
	}
	releaseFirst()
	waitUntil(t, vm.heardFailed(1), "SAM to hear that the first attempt failed")
	host.SelectAgent(t.Context(), "claude-code") // the browser
	if code := vm.prompt(after, "session", "live"); code != http.StatusAccepted {
		t.Fatalf("prompt: %d", code)
	}
	// Observe the actual saved marker as well as prompting before comparing
	// this turn with the restart retry's later view.
	waitUntil(t, func() bool {
		return host.PublishedStatus() == acp.HostPrompting && vm.record(after, "session").TurnStartedAt != 0
	}, "the persisted live turn")
	live := vm.record(after, "session").TurnStartedAt

	waitForResumes(t, after)
	after.sessionHostMu.Lock()
	still := after.sessionHosts["ws:session"]
	after.sessionHostMu.Unlock()
	record := vm.record(after, "session")
	if tries.Load() != 1 || still != host || host.PublishedStatus() != acp.HostPrompting {
		t.Errorf("the live agent was started again: %d attempts, same host %v, %s", tries.Load(), still == host, host.PublishedStatus())
	}
	if live == 0 || record.TurnStartedAt != live || record.UnreportedCutOff != 0 || len(record.CutOffTurns) != 0 {
		t.Errorf("the live turn %d was called cut off: %+v", live, record)
	}
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if len(vm.settled) != 1 || !vm.settled[0].Restored || vm.settled[0].CutOffTurn != 0 {
		t.Errorf("SAM heard: %+v", vm.settled)
	}
}

// Stopping a chat whose agent hangs on its way back waits for that agent; the other chats on the node
// are listed and reached meanwhile.
func TestStoppingAChatOnItsWayBackHoldsUpNoOther(t *testing.T) {
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	for _, id := range []string{"first", "second"} {
		vm.startChat(before, id)
		waitUntil(t, func() bool { return vm.record(before, id).Conversation != "" && vm.listed(before, id) == "ready" }, id)
	}
	after := vm.startAgent("hangload")
	after.acpConfig.LoadSessionTimeoutMs, after.acpConfig.InitTimeoutMs = 4000, 4000
	after.ResumeRememberedSessions()
	starting := func(id string) bool {
		after.sessionHostMu.Lock()
		host := after.sessionHosts["ws:"+id]
		after.sessionHostMu.Unlock()
		return host != nil && host.PublishedStatus() == acp.HostStarting
	}
	waitUntil(t, func() bool { return starting("first") && starting("second") }, "both chats on their way back")
	time.Sleep(300 * time.Millisecond) // into the conversation load, which hangs

	stopped := make(chan int, 1)
	go func() {
		stopped <- nodeManagementPOST(t, after, after.handleStopAgentSession, "ws", "first", "/", nil).Code
	}()
	time.Sleep(300 * time.Millisecond)
	listed := make(chan string, 1)
	go func() { listed <- vm.listed(after, "second") }()
	select {
	case status := <-listed:
		if status != "starting" {
			t.Errorf("the other chat is listed as %q", status)
		}
	case <-time.After(2 * time.Second):
		t.Error("listing the other chat waits for the stop")
	}
	if code := <-stopped; code != http.StatusOK {
		t.Fatalf("stop: %d", code)
	}
	// Nothing of this agent outlives the test.
	nodeManagementPOST(t, after, after.handleStopAgentSession, "ws", "second", "/", nil)
	waitForResumes(t, after)
}

// An evicted workspace takes no agent: a prompt to one of its chats does not start one there.
func TestAPromptStartsNoAgentInAnEvictedWorkspace(t *testing.T) {
	vm := newRentedVM(t)
	s := vm.startAgent("success")
	vm.startChat(s, "session")
	waitUntil(t, func() bool { return vm.record(s, "session").Conversation != "" && vm.listed(s, "session") == "ready" }, "the chat")
	if !s.finishLocalWorkspaceEviction(resourcemon.EvictionResult{Target: resourcemon.EvictionTarget{WorkspaceID: "ws", EvictionGeneration: s.workspaces["ws"].EvictionGeneration}}) {
		t.Fatal("the workspace was not evicted")
	}
	s.sessionHostMu.Lock()
	host := s.sessionHosts["ws:session"]
	s.sessionHostMu.Unlock()
	if host != nil {
		t.Fatalf("the eviction left the agent host: %s", host.PublishedStatus())
	}
	vm.told()

	if code := vm.prompt(s, "session", "after-eviction"); code == http.StatusAccepted {
		t.Errorf("a prompt to an evicted workspace was accepted")
	}
	waitForResumes(t, s)
	s.sessionHostMu.Lock()
	host = s.sessionHosts["ws:session"]
	s.sessionHostMu.Unlock()
	if host != nil || strings.Contains(vm.told(), "recovering") {
		t.Errorf("an agent was started in the evicted workspace: %v", host != nil)
	}
}

// The workspace's token may be renewed after a restart: SAM refusing it is no reason to stop telling.
func TestSAMIsToldOfAReturnOnceItKnowsTheToken(t *testing.T) {
	delay := sessionResumeDelay
	sessionResumeDelay = time.Millisecond
	defer func() { sessionResumeDelay = delay }()
	vm := newRentedVM(t)
	s := vm.startAgent("hang")
	vm.startChat(s, "session")
	waitUntil(t, func() bool { return vm.listed(s, "session") == "prompting" }, "the turn")
	turn := vm.record(s, "session").TurnStartedAt
	vm.unknown = 2
	resumeAndWait(t, vm.startAgent("hang"))
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if len(vm.settled) != 1 || vm.settled[0].CutOffTurn != turn {
		t.Errorf("SAM heard of the turn %d: %+v", turn, vm.settled)
	}
}

// Telling SAM ends after a bounded number of tries, and the turn that was cut off stays recorded for
// the next restart to report.
func TestTellingSAMOfAReturnEnds(t *testing.T) {
	delay, tries := sessionResumeDelay, restartReportTries
	sessionResumeDelay, restartReportTries = time.Millisecond, 3
	defer func() { sessionResumeDelay, restartReportTries = delay, tries }()
	vm := newRentedVM(t)
	s := vm.startAgent("hang")
	vm.startChat(s, "session")
	waitUntil(t, func() bool { return vm.listed(s, "session") == "prompting" }, "the turn")
	turn := vm.record(s, "session").TurnStartedAt
	vm.deaf = 1000
	after := vm.startAgent("success")
	resumeAndWait(t, after)
	vm.mu.Lock()
	left, heard := vm.deaf, len(vm.settled)
	vm.deaf = 0
	vm.mu.Unlock()
	if heard != 0 || left != 1000-restartReportTries {
		t.Errorf("SAM was asked %d times and heard %d", 1000-left, heard)
	}
	if record := vm.record(after, "session"); record.UnreportedCutOff != turn {
		t.Errorf("the turn %d to report was forgotten: %+v", turn, record)
	}

	// The person goes on and a turn finishes: the old turn is no longer one to continue.
	if code := vm.prompt(after, "session", "next"); code != http.StatusAccepted {
		t.Fatalf("prompt: %d", code)
	}
	waitUntil(t, vm.answered(after, "session", "next"), "the answer")
	waitUntil(t, func() bool { return vm.record(after, "session").UnreportedCutOff == 0 }, "the old turn to be dropped")
	resumeAndWait(t, vm.startAgent("success"))
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if len(vm.settled) != 1 || vm.settled[0].CutOffTurn != 0 {
		t.Errorf("SAM was told of a cut-off turn in an idle chat: %+v", vm.settled)
	}
}

// A killed agent leaves its coding agent working in the container. The next agent ends it once host
// setup is done, also for a chat whose agent is not started again.
func TestALeftoverAgentEndsAlsoForAChatThatStaysStopped(t *testing.T) {
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	vm.startChat(before, "session")
	waitUntil(t, func() bool { return vm.listed(before, "session") == "ready" }, "the chat")

	container, end := previousAgentsContainer, endPreviousContainerAgents
	defer func() { previousAgentsContainer, endPreviousContainerAgents = container, end }()
	var mu sync.Mutex
	var ended []string
	previousAgentsContainer = func(context.Context, *Server, *WorkspaceRuntime) (string, error) { return "container-of-ws", nil }
	endPreviousContainerAgents = func(_ context.Context, containerID string) (int, error) {
		mu.Lock()
		defer mu.Unlock()
		ended = append(ended, containerID)
		return 1, nil
	}
	after := vm.startAgent("success")
	after.config.ContainerMode = true
	ready := after.BeginSystemProvisioning()
	after.ResumeRememberedSessions()
	stopped := make(chan int, 1)
	go func() {
		stopped <- nodeManagementPOST(t, after, after.handleStopAgentSession, "ws", "session", "/", nil).Code
	}()
	select {
	case code := <-stopped:
		if code != http.StatusOK {
			t.Fatalf("stop: %d", code)
		}
	case <-time.After(5 * time.Second):
		ready(nil)
		t.Fatal("stopping a chat waits for host setup")
	}
	time.Sleep(200 * time.Millisecond)
	mu.Lock()
	early := len(ended)
	mu.Unlock()
	if early != 0 {
		t.Fatal("agents were ended before host setup, which restarts Docker")
	}
	ready(nil)
	waitForResumes(t, after)
	mu.Lock()
	defer mu.Unlock()
	if len(ended) != 1 || ended[0] != "container-of-ws" {
		t.Errorf("the leftover agent was ended in %v", ended)
	}
	after.sessionHostMu.Lock()
	defer after.sessionHostMu.Unlock()
	if after.sessionHosts["ws:session"] != nil {
		t.Error("the stopped chat got its agent back")
	}
}

// While the coding agent an earlier run left in the container cannot be ended, no other one starts
// there: the chat waits for its next attempt.
func TestNoAgentStartsWhileAnEarlierOneMayStillWork(t *testing.T) {
	delay := sessionResumeDelay
	sessionResumeDelay = 10 * time.Millisecond
	defer func() { sessionResumeDelay = delay }()
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	vm.startChat(before, "session")
	waitUntil(t, func() bool { return vm.listed(before, "session") == "ready" }, "the chat")

	container, end := previousAgentsContainer, endPreviousContainerAgents
	defer func() { previousAgentsContainer, endPreviousContainerAgents = container, end }()
	const failures = 3
	var calls atomic.Int32
	var after *Server
	var startedBeside atomic.Bool
	previousAgentsContainer = func(context.Context, *Server, *WorkspaceRuntime) (string, error) { return "container-of-ws", nil }
	endPreviousContainerAgents = func(context.Context, string) (int, error) {
		after.sessionHostMu.Lock()
		if after.sessionHosts["ws:session"] != nil {
			startedBeside.Store(true)
		}
		after.sessionHostMu.Unlock()
		if calls.Add(1) <= failures {
			return 0, errors.New("docker exec: connection refused")
		}
		return 1, nil
	}
	after = vm.startAgent("success")
	// The workspace was there before this agent, in a container. The fixture agent itself runs
	// outside one.
	ready := after.BeginSystemProvisioning()
	after.config.ContainerMode = true
	after.ResumeRememberedSessions()
	after.config.ContainerMode = false
	ready(nil)
	waitForResumes(t, after)
	if got := vm.listed(after, "session"); got != "ready" {
		t.Fatalf("the chat is %q", got)
	}
	if calls.Load() != failures+1 || startedBeside.Load() {
		t.Errorf("%d tries to end the earlier agent; an agent started beside it: %v", calls.Load(), startedBeside.Load())
	}
}

// Temporary, until tasks/backlog/2026-12-28-own-machine-restart-restore.md: someone's own machine,
// Linux or Mac, keeps how chats came back before, where attempts reopen the conversation and nothing
// more. That task removes this test.
func TestAnOwnMachineTemporarilyKeepsTodaysReturnOfAChat_UntilOwnMachineRestore(t *testing.T) {
	delay, restore, start := sessionResumeDelay, restoreResumedSessionAgent, startResumedSessionAgent
	sessionResumeDelay = 0
	defer func() {
		sessionResumeDelay, restoreResumedSessionAgent, startResumedSessionAgent = delay, restore, start
	}()
	vm := newRentedVM(t)
	s := vm.startAgent("hang")
	s.config.ResumeSessionsOnStart = true // what the machine service sets for a workspace's agent
	vm.startChat(s, "session")
	waitUntil(t, func() bool { return vm.listed(s, "session") == "prompting" }, "the turn")
	turn := vm.record(s, "session").TurnStartedAt

	var reopened, fresh atomic.Int32
	restoreResumedSessionAgent = func(context.Context, *acp.SessionHost, string, string, string) error {
		reopened.Add(1)
		return errors.New("the conversation does not open")
	}
	startResumedSessionAgent = func(context.Context, *acp.SessionHost, string) error {
		fresh.Add(1)
		return nil
	}
	after := vm.startAgent("hang")
	after.config.ResumeSessionsOnStart = true
	// An own machine's workspace is registered when its agent starts; the restore adds none.
	after.upsertWorkspaceRuntime("ws", "owner/repo", "main", "running", "token", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "chat"})
	vm.told()
	resumeAndWait(t, after)
	if reopened.Load() != sessionResumeAttempts || fresh.Load() != 0 {
		t.Errorf("%d reopens and %d fresh starts", reopened.Load(), fresh.Load())
	}
	vm.mu.Lock()
	settled := len(vm.settled)
	vm.mu.Unlock()
	if told := vm.told(); settled != 0 || strings.Contains(told, "recovering") {
		t.Errorf("SAM was told of the return: %q, %d reports", told, settled)
	}
	if record := vm.record(after, "session"); record.UnreportedCutOff != 0 || record.TurnStartedAt != turn {
		t.Errorf("a cut-off turn was recorded for SAM to continue: %+v", record)
	}
	if code := vm.prompt(after, "session", "later"); code == 0 {
		t.Fatal("no answer to the prompt")
	}
	waitForResumes(t, after)
	if reopened.Load() != sessionResumeAttempts {
		t.Error("the prompt started the chat again")
	}
}

// Temporary, until tasks/backlog/2026-12-28-own-machine-restart-restore.md, like the test above, but
// through the real handshake: a conversation that will not open on an own machine ends each attempt
// in an error SAM is told of, and the chat is marked failed, as before.
func TestAnOwnMachineTemporarilyReportsAChatThatWillNotOpen_UntilOwnMachineRestore(t *testing.T) {
	delay := sessionResumeDelay
	sessionResumeDelay = 0
	defer func() { sessionResumeDelay = delay }()
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	before.config.ResumeSessionsOnStart = true
	vm.startChat(before, "session")
	waitUntil(t, func() bool {
		return vm.record(before, "session").Conversation != "" && vm.listed(before, "session") == "ready"
	}, "the chat")

	after := vm.startAgent("lost") // its coding agent opens no conversation
	after.config.ResumeSessionsOnStart = true
	after.upsertWorkspaceRuntime("ws", "owner/repo", "main", "running", "token", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "chat"})
	vm.told()
	resumeAndWait(t, after)
	waitUntil(t, func() bool {
		session, ok := after.agentSessions.Get("ws", "session")
		return ok && session.Status == agentsessions.StatusError
	}, "the chat marked failed")
	// Each attempt starts with "recovering", as on main; each failed one must end in "error".
	waitUntil(t, func() bool {
		vm.mu.Lock()
		defer vm.mu.Unlock()
		return strings.Count(strings.Join(vm.activities, " "), "error") == sessionResumeAttempts
	}, "an error per failed attempt")
}

// Temporary, until tasks/backlog/2026-12-28-own-machine-restart-restore.md: on an own machine a chat
// whose coding agent never opened a conversation is not brought back, and SAM hears nothing of it,
// as before. A rented VM starts it afresh (TestARestartDuringTheFirstStartReportsTheFirstTurn).
func TestAnOwnMachineTemporarilyLeavesAChatWithNoConversation_UntilOwnMachineRestore(t *testing.T) {
	delay := sessionResumeDelay
	sessionResumeDelay = 0
	defer func() { sessionResumeDelay = delay }()
	vm := newRentedVM(t)
	before := vm.startAgent("hangnew")
	before.config.ResumeSessionsOnStart = true
	before.acpConfig.NewSessionTimeoutMs = 500
	vm.startChat(before, "session")
	// An own machine writes no turn into the record, so the start itself is what is waited for.
	waitUntil(t, func() bool { return vm.listed(before, "session") == "starting" }, "the first start")
	before.StopAllWorkspacesAndSessions()
	time.Sleep(time.Second) // past the old process's failed start

	after := vm.startAgent("success")
	after.config.ResumeSessionsOnStart = true
	after.upsertWorkspaceRuntime("ws", "owner/repo", "main", "running", "token", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "chat"})
	vm.told()
	resumeAndWait(t, after)
	time.Sleep(200 * time.Millisecond) // reports travel beside the work
	if told := vm.told(); told != "" {
		t.Errorf("SAM was told %q", told)
	}
	if _, known := after.agentSessions.Get("ws", "session"); known {
		t.Error("the chat was registered again")
	}
	if status := vm.listed(after, "session"); status != "absent" {
		t.Errorf("SAM reads %q", status)
	}
}

// A chat brought back after a restart sleeps and wakes like any other: the sleep saves the
// conversation it came back with, a later restart leaves it asleep, and waking reopens that conversation.
func TestAChatBroughtBackSleepsAndWakes(t *testing.T) {
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	vm.startChat(before, "session")
	waitUntil(t, func() bool {
		return vm.record(before, "session").Conversation != "" && vm.listed(before, "session") == "ready"
	}, "the chat")
	// The chat was started with interaction settings; every later host must keep them.
	before.changeRememberedSession("session", func(remembered *rememberedSession) bool {
		remembered.Interactions.Enabled = true
		return true
	})

	after := vm.startAgent("success")
	resumeAndWait(t, after)
	if status := vm.listed(after, "session"); status != "ready" {
		t.Fatalf("the chat came back as %q", status)
	}

	// What a sleep writes into its snapshot, so that the wake resumes the same conversation.
	manifest := snapshotManifest{}
	after.populateSnapshotHarnessIdentity(&manifest, "ws", "session", "", "claude-code")
	if manifest.AcpSessionID != "fixture-provider-session" || manifest.AgentType != "claude-code" {
		t.Fatalf("the sleep would save %q of %q", manifest.AcpSessionID, manifest.AgentType)
	}
	if token := after.callbackTokenForWorkspace("ws"); token != "token" {
		t.Fatalf("the sleep would report with %q", token)
	}
	if w := nodeManagementPOST(t, after, after.handleSuspendAgentSession, "ws", "session", "/", nil); w.Code != http.StatusOK {
		t.Fatalf("sleep: %d %s", w.Code, w.Body)
	}
	if status := vm.record(after, "session").Status; status != agentsessions.StatusSuspended {
		t.Fatalf("the chat is on record as %q after its sleep", status)
	}

	// The agent restarts while the chat sleeps: it stays asleep, with its conversation.
	asleep := vm.startAgent("success")
	resumeAndWait(t, asleep)
	if asleep.sessionHosts["ws:session"] != nil {
		t.Fatal("a restart woke a sleeping chat")
	}
	if session, _ := asleep.agentSessions.Get("ws", "session"); session.Status != agentsessions.StatusSuspended || session.AcpSessionID != "fixture-provider-session" {
		t.Fatalf("the sleeping chat came back as %+v", session)
	}

	// The wake.
	if w := nodeManagementPOST(t, asleep, asleep.handleResumeAgentSession, "ws", "session", "/", map[string]any{"restoreAgent": true}); w.Code != http.StatusOK {
		t.Fatalf("wake: %d %s", w.Code, w.Body)
	}
	waitUntil(t, func() bool { return vm.listed(asleep, "session") == "ready" }, "the woken chat")
	asleep.sessionHostMu.Lock()
	woken := asleep.sessionHosts["ws:session"]
	asleep.sessionHostMu.Unlock()
	if woken == nil || !woken.AcpInteractionBridgeEnabled() {
		t.Fatal("the woken chat lost its interaction settings")
	}
	if session, _ := asleep.agentSessions.Get("ws", "session"); session.AcpSessionID != "fixture-provider-session" {
		t.Fatalf("the wake opened another conversation: %+v", session)
	}
	if code := vm.prompt(asleep, "session", "after-wake"); code != http.StatusAccepted {
		t.Fatalf("prompt after the wake: %d", code)
	}
	waitUntil(t, vm.answered(asleep, "session", "after-wake"), "the answer after the wake")
}

// Whether an earlier run may have left agents is read and cleared while other code copies the
// workspace (sleep, eviction, resource history), so it is guarded like the rest of the workspace.
func TestEndingLeftoverAgentsRacesNoCopyOfTheWorkspace(t *testing.T) {
	vm := newRentedVM(t)
	s := vm.startAgent("success")
	runtime := s.upsertWorkspaceRuntime("ws", "owner/repo", "main", "running", "token", workspaceRuntimeOpts{ProjectID: "project"})
	s.workspaceMu.Lock()
	runtime.PreviousAgents = true
	s.workspaceMu.Unlock()
	container, end := previousAgentsContainer, endPreviousContainerAgents
	defer func() { previousAgentsContainer, endPreviousContainerAgents = container, end }()
	previousAgentsContainer = func(context.Context, *Server, *WorkspaceRuntime) (string, error) { return "container-of-ws", nil }
	var ends atomic.Int32
	endPreviousContainerAgents = func(context.Context, string) (int, error) { ends.Add(1); return 0, nil }

	copies := make(chan struct{})
	go func() {
		defer close(copies)
		for i := 0; i < 200; i++ {
			if _, err := s.evictionWorkspaceRuntimeSnapshot("ws"); err != nil {
				t.Error(err)
				return
			}
		}
	}()
	if err := s.endPreviousAgents(context.Background(), runtime); err != nil {
		t.Fatal(err)
	}
	<-copies
	if ends.Load() != 1 {
		t.Fatalf("the container was swept %d times", ends.Load())
	}
	if copy, _ := s.evictionWorkspaceRuntimeSnapshot("ws"); copy.PreviousAgents {
		t.Fatal("the workspace still says an earlier run may have left agents")
	}
	if err := s.endPreviousAgents(context.Background(), runtime); err != nil || ends.Load() != 1 {
		t.Fatalf("a second sweep ran: %v, %d", err, ends.Load())
	}
}

// While SAM cannot be told how a chat came back, the person sends a message and the agent is still on
// it when the report arrives. The report says so: SAM stores the activity a report carries, and an
// "idle" would undo the "prompting" of that turn.
func TestAReportThatArrivesLateSaysTheTurnInProgress(t *testing.T) {
	delay := sessionResumeDelay
	sessionResumeDelay = 100 * time.Millisecond
	defer func() { sessionResumeDelay = delay }()
	vm := newRentedVM(t)
	s := vm.startAgent("hang")
	vm.startChat(s, "session")
	waitUntil(t, func() bool { return vm.listed(s, "session") == "prompting" }, "the turn")
	vm.mu.Lock()
	vm.deaf = 1000
	vm.mu.Unlock()

	after := vm.startAgent("hang")
	after.ResumeRememberedSessions()
	waitUntil(t, func() bool { return vm.listed(after, "session") == "ready" }, "the chat")
	sent := time.Now().UnixMilli()
	if code := vm.prompt(after, "session", "next"); code != http.StatusAccepted {
		t.Fatalf("prompt: %d", code)
	}
	waitUntil(t, func() bool { return vm.listed(after, "session") == "prompting" }, "the new turn")
	vm.mu.Lock()
	asked := 1000 - vm.deaf
	vm.deaf = 0
	vm.mu.Unlock()
	if asked == 0 {
		t.Fatal("SAM was not asked while it could not answer")
	}
	waitForResumes(t, after)
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if len(vm.settled) != 1 || !vm.settled[0].Restored {
		t.Fatalf("SAM was told: %+v", vm.settled)
	}
	said := vm.settledAs[0]
	if said.activity != "prompting" || said.promptStartedAt == nil || *said.promptStartedAt < sent {
		t.Errorf("the report said %q, turn start %v, of a turn started at or after %d", said.activity, said.promptStartedAt, sent)
	}
}

// While SAM cannot be told how a chat came back, the person goes on and a turn finishes. The report
// that finally arrives names no cut-off turn: there is nothing left to continue.
func TestAReportThatArrivesLateNamesNoFinishedTurn(t *testing.T) {
	delay := sessionResumeDelay
	sessionResumeDelay = 100 * time.Millisecond
	defer func() { sessionResumeDelay = delay }()
	vm := newRentedVM(t)
	s := vm.startAgent("hang")
	vm.startChat(s, "session")
	waitUntil(t, func() bool { return vm.listed(s, "session") == "prompting" }, "the turn")
	vm.mu.Lock()
	vm.deaf = 1000
	vm.mu.Unlock()

	after := vm.startAgent("success")
	after.ResumeRememberedSessions()
	waitUntil(t, func() bool { return vm.listed(after, "session") == "ready" }, "the chat")
	if code := vm.prompt(after, "session", "next"); code != http.StatusAccepted {
		t.Fatalf("prompt: %d", code)
	}
	waitUntil(t, vm.answered(after, "session", "next"), "the answer")
	waitUntil(t, func() bool { return vm.record(after, "session").UnreportedCutOff == 0 }, "the old turn to be dropped")
	vm.mu.Lock()
	asked := 1000 - vm.deaf
	vm.deaf = 0
	vm.mu.Unlock()
	if asked == 0 {
		t.Fatal("SAM was not asked while it could not answer")
	}
	waitForResumes(t, after)
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if len(vm.settled) != 1 || !vm.settled[0].Restored || vm.settled[0].CutOffTurn != 0 || len(vm.settled[0].CutOffTurns) != 0 {
		t.Errorf("SAM was told: %+v", vm.settled)
	}
}

// A VM hosts several workspaces. Each one's chats are kept and forgotten on their own, and a chat whose
// workspace was evicted or is being deleted does not come back.
func TestEachWorkspaceKeepsItsOwnChats(t *testing.T) {
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	vm.startChat(before, "session")
	waitUntil(t, func() bool { return vm.record(before, "session").Conversation != "" }, "the chat")
	for _, ws := range []string{"other", "evicted", "deleting"} {
		if err := before.store.UpsertWorkspaceMetadata(persistence.WorkspaceMetadata{WorkspaceID: ws, Repository: "owner/repo", Branch: "main", Evicted: ws == "evicted"}); err != nil {
			t.Fatal(err)
		}
		if err := before.writeRememberedSession(rememberedSession{WorkspaceID: ws, SessionID: "chat-of-" + ws, AgentType: "claude-code", Status: agentsessions.StatusRunning}); err != nil {
			t.Fatal(err)
		}
	}
	if err := before.store.PutWorkspaceDeletion("deleting", "{}"); err != nil {
		t.Fatal(err)
	}

	// Deleting one workspace forgets its chats only.
	before.forgetRememberedSessions("other")
	if names := before.rememberedSessionNames(); strings.Join(names, " ") != "chat-of-deleting.json chat-of-evicted.json session.json" {
		t.Fatalf("kept %v", names)
	}

	after := vm.startAgent("success")
	resumeAndWait(t, after)
	if status := vm.listed(after, "session"); status != "ready" {
		t.Errorf("the chat of the workspace that stays came back as %q", status)
	}
	if names := after.rememberedSessionNames(); len(names) != 1 || names[0] != "session.json" {
		t.Errorf("kept %v", names)
	}
	for _, ws := range []string{"evicted", "deleting"} {
		if _, ok := after.agentSessions.Get(ws, "chat-of-"+ws); ok {
			t.Errorf("the chat of the %s workspace came back", ws)
		}
	}
}

// SAM sends a chat's start again when it did not get the answer. The repeat changes the chat's
// settings, never what the record says about its turns: neither the turns a restart cut off nor the
// turn the coding agent is working on.
func TestARepeatedStartKeepsWhatTheRecordSaysOfTheTurns(t *testing.T) {
	delay := sessionResumeDelay
	sessionResumeDelay = time.Millisecond
	defer func() { sessionResumeDelay = delay }()
	vm := newRentedVM(t)
	before := vm.startAgent("hang")
	vm.startChat(before, "session")
	waitUntil(t, func() bool { return vm.listed(before, "session") == "prompting" }, "the first turn")
	first := vm.record(before, "session").TurnStartedAt

	after := vm.startAgent("hang")
	resumeAndWait(t, after)
	cut := vm.record(after, "session").CutOffTurns
	if len(cut) != 1 || cut[0] < first {
		t.Fatalf("cut-off turns on record: %v (the turn began at %d)", cut, first)
	}
	if code := vm.prompt(after, "session", "second"); code != http.StatusAccepted {
		t.Fatalf("prompt: %d", code)
	}
	waitUntil(t, func() bool { return vm.record(after, "session").TurnStartedAt != 0 }, "the second turn")
	second := vm.record(after, "session").TurnStartedAt

	nodeManagementPOST(t, after, after.handleStartAgentSession, "ws", "session", "/", map[string]any{"agentType": "claude-code", "initialPrompt": "begin", "model": "repeated"})
	record := vm.record(after, "session")
	if record.Profile.Model != "repeated" {
		t.Fatalf("the repeated start was not taken: %+v", record.Profile)
	}
	if len(record.CutOffTurns) != 1 || record.CutOffTurns[0] != cut[0] || record.TurnStartedAt != second {
		t.Errorf("after the repeated start: cut off %v, working since %d (want %d, %d)", record.CutOffTurns, record.TurnStartedAt, cut[0], second)
	}
}

// A chat put to sleep in the middle of a turn ended that turn: after its wake, a restart of the VM
// agent names no turn for SAM to continue.
func TestASleepEndsTheTurnOnRecord(t *testing.T) {
	delay := sessionResumeDelay
	sessionResumeDelay = time.Millisecond
	defer func() { sessionResumeDelay = delay }()
	vm := newRentedVM(t)
	s := vm.startAgent("hang")
	vm.startChat(s, "session")
	waitUntil(t, func() bool { return vm.listed(s, "session") == "prompting" }, "the turn")
	if w := nodeManagementPOST(t, s, s.handleSuspendAgentSession, "ws", "session", "/", nil); w.Code != http.StatusOK {
		t.Fatalf("sleep: %d %s", w.Code, w.Body)
	}
	if record := vm.record(s, "session"); record.TurnStartedAt != 0 || record.UnreportedCutOff != 0 {
		t.Fatalf("the slept chat is on record as working: %+v", record)
	}

	woken := vm.startAgent("success")
	resumeAndWait(t, woken)
	if w := nodeManagementPOST(t, woken, woken.handleResumeAgentSession, "ws", "session", "/", map[string]any{"restoreAgent": true}); w.Code != http.StatusOK {
		t.Fatalf("wake: %d %s", w.Code, w.Body)
	}
	waitUntil(t, func() bool { return vm.listed(woken, "session") == "ready" }, "the woken chat")
	vm.mu.Lock()
	vm.settled = nil
	vm.mu.Unlock()

	restarted := vm.startAgent("success")
	resumeAndWait(t, restarted)
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if len(vm.settled) != 1 || vm.settled[0].CutOffTurn != 0 || len(vm.settled[0].CutOffTurns) != 0 {
		t.Errorf("SAM was told of a cut-off turn: %+v", vm.settled)
	}
}

// A workspace evicted while its chat was on its way back, and restored before the next try, leaves
// the chat marked failed (`evictWorkspace`). The next try brings the chat back, and it answers.
func TestAChatMarkedFailedComesBackWithItsWorkspace(t *testing.T) {
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	vm.startChat(before, "session")
	waitUntil(t, func() bool {
		return vm.record(before, "session").Conversation != "" && vm.listed(before, "session") == "ready"
	}, "the chat")

	after := vm.startAgent("success")
	after.upsertWorkspaceRuntime("ws", "owner/repo", "main", "running", "token", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "chat"})
	if _, _, err := after.agentSessions.CreateRouted("ws", "session", "", "", "project", "chat"); err != nil {
		t.Fatal(err)
	}
	if err := after.agentSessions.MarkError("ws", "session", "claude-code", "Workspace evicted due to resource pressure"); err != nil {
		t.Fatal(err)
	}
	resumeAndWait(t, after)
	if session, _ := after.agentSessions.Get("ws", "session"); session.Status != agentsessions.StatusRunning || session.Error != "" {
		t.Fatalf("the chat came back as %+v", session)
	}
	waitUntil(t, func() bool { return vm.listed(after, "session") == "ready" }, "the chat")
	if code := vm.prompt(after, "session", "next"); code != http.StatusAccepted {
		t.Fatalf("prompt: %d", code)
	}
	waitUntil(t, vm.answered(after, "session", "next"), "the answer")
}

// Host setup restarts Docker, so without it no coding agent can run. A chat whose agent restarted on
// a VM whose setup failed is not left starting: SAM hears it was not brought back, and why.
func TestAChatIsNotLeftStartingWhenHostSetupFails(t *testing.T) {
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	vm.startChat(before, "session")
	waitUntil(t, func() bool { return vm.listed(before, "session") == "ready" }, "the chat")

	after := vm.startAgent("success")
	ready := after.BeginSystemProvisioning()
	after.ResumeRememberedSessions()
	ready(errors.New("docker did not come back"))
	waitForResumes(t, after)
	if after.sessionHosts["ws:session"] != nil {
		t.Fatal("a coding agent was started without host setup")
	}
	if status := vm.listed(after, "session"); status == "starting" {
		t.Errorf("the chat is still listed as %q", status)
	}
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if len(vm.settled) != 1 || vm.settled[0].Restored || !strings.Contains(vm.settled[0].Error, "docker did not come back") {
		t.Errorf("SAM was told %+v", vm.settled)
	}
}

// Temporary, until tasks/backlog/2026-12-28-own-machine-restart-restore.md: on an own machine the
// chat's record keeps the fields it had before restarts were restored. Nothing of a turn is written
// there, since nothing on an own machine continues one. The rented VM is the control.
func TestAnOwnMachineTemporarilyWritesTheRecordAsBefore_UntilOwnMachineRestore(t *testing.T) {
	before := []string{"AgentType", "ChatSessionID", "Conversation", "Interactions", "Profile", "ProjectID", "SessionID", "Status", "Task", "WorkspaceID", "Worktree"}
	for name, ownMachine := range map[string]bool{"own machine": true, "rented VM": false} {
		t.Run(name, func(t *testing.T) {
			vm := newRentedVM(t)
			s := vm.startAgent("hang")
			if ownMachine { // what the machine service sets for a slot's agent
				s.config.Role, s.config.ResumeSessionsOnStart = config.RoleStandalone, true
			}
			vm.startChat(s, "session")
			waitUntil(t, func() bool { return vm.listed(s, "session") == "prompting" }, "the turn")
			waitUntil(t, func() bool { return vm.record(s, "session").Conversation != "" }, "the conversation on record")
			body, err := os.ReadFile(filepath.Join(s.rememberedSessionsDir(), rememberedSessionName("session")))
			if err != nil {
				t.Fatal(err)
			}
			var fields map[string]json.RawMessage
			if err := json.Unmarshal(body, &fields); err != nil {
				t.Fatal(err)
			}
			keys := make([]string, 0, len(fields))
			for key := range fields {
				keys = append(keys, key)
			}
			sort.Strings(keys)
			if ownMachine && !slices.Equal(keys, before) {
				t.Errorf("own machine record fields %v, want %v", keys, before)
			}
			if !ownMachine && !slices.Contains(keys, "TurnStartedAt") {
				t.Errorf("a rented VM does not record the running turn: %v", keys)
			}
		})
	}
}

// A stop waits for a coding agent that is still starting. Another chat whose start fails meanwhile
// must not be ended either: every host is marked before the first one is stopped. Which host the
// stop takes first is the map's order, so the run is repeated; with each host marked only just
// before its own stop, every run told SAM "error".
func TestARestartDuringSeveralFirstStartsEndsNoChat(t *testing.T) {
	for run := 0; run < 2; run++ {
		t.Run(strconv.Itoa(run), func(t *testing.T) {
			vm := newRentedVM(t)
			s := vm.startAgent("hangnew")
			s.acpConfig.NewSessionTimeoutMs = 2500 // the chat the stop may wait for
			vm.startChat(s, "slow")
			s.acpConfig.NewSessionTimeoutMs = 800 // the chat whose start fails meanwhile
			vm.startChat(s, "quick")
			waitUntil(t, func() bool {
				return vm.record(s, "slow").TurnStartedAt != 0 && vm.record(s, "quick").TurnStartedAt != 0
			}, "both first turns on record")
			vm.told()
			s.StopAllWorkspacesAndSessions()
			time.Sleep(200 * time.Millisecond) // past both failed starts (the stop waited for the slow one)
			if told := vm.told(); strings.Contains(told, "error") {
				t.Fatalf("a chat was ended on the agent's way out: SAM was told %q", told)
			}
			s.eventMu.Lock()
			defer s.eventMu.Unlock()
			for _, event := range s.nodeEvents {
				if event.Type == "agent_session.start_failed" {
					t.Errorf("a cut-short start was recorded as failed: %+v", event)
				}
			}
		})
	}
}

// A chat the next agent cannot bring back (no record: not kept, or not saved) fails its cut-short
// start as before, so that its task does not wait for a return that cannot come.
func TestARestartDuringTheFirstStartOfAChatNotKeptFailsIt(t *testing.T) {
	vm := newRentedVM(t)
	s := vm.startAgent("hangnew")
	s.acpConfig.NewSessionTimeoutMs = 500
	vm.startChat(s, "session")
	waitUntil(t, func() bool { return vm.record(s, "session").TurnStartedAt != 0 }, "the first turn on record")
	s.removeRememberedSession(rememberedSessionName("session")) // as for a chat that is not kept
	s.StopAllWorkspacesAndSessions()
	waitUntil(t, func() bool {
		s.eventMu.Lock()
		defer s.eventMu.Unlock()
		for _, event := range s.nodeEvents {
			if event.Type == "agent_session.start_failed" {
				return true
			}
		}
		return false
	}, "the start recorded as failed")
}

// A start's interaction settings are kept for later hosts of the chat, so a host made after a
// restart or for a wake does not get older ones (from the chat's creation or an earlier record).
func TestAStartKeepsItsInteractionSettingsForLaterHosts(t *testing.T) {
	vm := newRentedVM(t)
	s := vm.startAgent("hang")
	s.upsertWorkspaceRuntime("ws", "owner/repo", "main", "running", "token", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "chat"})
	if _, _, err := s.agentSessions.CreateRouted("ws", "session", "", "", "project", "chat"); err != nil {
		t.Fatal(err)
	}
	s.sessionHostMu.Lock()
	s.sessionManualInteractionConfig = map[string]acp.AcpInteractionRuntimeConfig{"ws:session": {Enabled: true, PermissionDeadlineMs: 1000}}
	s.sessionHostMu.Unlock()
	w := nodeManagementPOST(t, s, s.handleStartAgentSession, "ws", "session", "/", map[string]any{
		"agentType": "claude-code", "initialPrompt": "begin",
		"acpInteractions": map[string]any{"enabled": false, "permissionDeadlineMs": 9000}, // disabled: no bounds needed
	})
	if w.Code != http.StatusAccepted {
		t.Fatalf("start: %d %s", w.Code, w.Body)
	}
	// The accepted start runs asynchronously. Keep its registry writes inside the
	// fixture's lifetime before cleanup stops the host and removes its state.
	waitUntil(t, func() bool {
		return vm.listed(s, "session") == "prompting" && vm.record(s, "session").TurnStartedAt != 0
	}, "the persisted started turn")
	s.sessionHostMu.Lock()
	kept := s.sessionManualInteractionConfig["ws:session"]
	s.sessionHostMu.Unlock()
	if kept.PermissionDeadlineMs != 9000 {
		t.Errorf("later hosts get %+v, not the start's settings", kept)
	}
}

// While this agent ends, a host made for a chat (a browser or a prompt arriving during the stop)
// is marked like the others, and nothing unmarks a host until the next agent: a start cut short
// then is reported as recovering, never as an error that ends the chat.
func TestWhileTheAgentEndsNoHostIsUnmarked(t *testing.T) {
	for name, unmark := range map[string]func(s *Server, host *acp.SessionHost){
		"host made while ending": func(*Server, *acp.SessionHost) {},
		"unmarked by a return":   func(s *Server, host *acp.SessionHost) { s.unmarkRetryingFailedStart(host) },
	} {
		t.Run(name, func(t *testing.T) {
			vm := newRentedVM(t)
			s := vm.startAgent("hangnew")
			s.acpConfig.NewSessionTimeoutMs = 300
			s.upsertWorkspaceRuntime("ws", "owner/repo", "main", "running", "token", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "chat"})
			session, _, err := s.agentSessions.CreateRouted("ws", "session", "", "", "project", "chat")
			if err != nil {
				t.Fatal(err)
			}
			runtime, _ := s.getWorkspaceRuntime("ws")
			s.beginEndingAgents()
			host := s.getOrCreateSessionHost("ws:session", "ws", "session", session, runtime, "")
			if host == nil {
				t.Fatal("no host")
			}
			unmark(s, host)
			vm.told()
			host.SelectAgent(context.Background(), "claude-code")
			if host.Status() == acp.HostReady {
				t.Fatal("the start did not fail; nothing was tested")
			}
			time.Sleep(200 * time.Millisecond) // reports travel beside the work
			told := vm.told()
			if strings.Contains(told, "error") || !strings.Contains(told, "recovering") {
				t.Fatalf("SAM was told %q", told)
			}
		})
	}
}

// A browser that names no worktree may open a chat's agent on the main checkout while the chat, which
// works in a worktree, is on its way back. That agent is the person's now and keeps running, but the
// turn the restart cut off is not continued there: SAM would run it in the wrong checkout. The chat
// stays remembered in its worktree, and the turn is not reported again by a later restart.
func TestAChatThatCameBackInAnotherCheckoutDoesNotContinueItsTurn(t *testing.T) {
	delay := sessionResumeDelay
	sessionResumeDelay = 3 * time.Second
	defer func() { sessionResumeDelay = delay }()
	vm := newRentedVM(t)
	worktree := filepath.Join(vm.dir, "worktrees", "feature")
	before := vm.startAgent("hang")
	vm.startChat(before, "session")
	waitUntil(t, func() bool {
		return vm.record(before, "session").Conversation != "" && vm.listed(before, "session") == "prompting"
	}, "the turn")
	before.changeRememberedSession("session", func(remembered *rememberedSession) bool {
		remembered.Worktree = worktree
		return true
	})

	after := vm.startAgent("success")
	after.ResumeRememberedSessions()
	// The worktree cannot be resolved here, so the first attempt fails.
	waitUntil(t, vm.heardFailed(1), "the first attempt to fail")
	if record := vm.record(after, "session"); record.UnreportedCutOff == 0 {
		t.Fatalf("the restart cut off no turn: %+v", record)
	}
	session, ok := after.agentSessions.Get("ws", "session")
	runtime, found := after.getWorkspaceRuntime("ws")
	if !ok || !found {
		t.Fatalf("the chat is not registered: %v %v", ok, found)
	}
	host := after.getOrCreateSessionHost("ws:session", "ws", "session", session, runtime, "") // the browser
	if host == nil || host.ContainerWorkDir() == worktree {
		t.Fatalf("the browser's agent: %v", host)
	}
	host.SelectAgent(t.Context(), "claude-code")

	waitForResumes(t, after)
	if status := host.PublishedStatus(); status != acp.HostReady {
		t.Errorf("the browser's agent was not left running: %s", status)
	}
	record := vm.record(after, "session")
	if record.Worktree != worktree || record.UnreportedCutOff != 0 {
		t.Errorf("the chat's record: %+v", record)
	}
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if len(vm.settled) != 1 || !vm.settled[0].Restored || vm.settled[0].CutOffTurn != 0 {
		t.Errorf("SAM was told to continue the turn in the main checkout: %+v", vm.settled)
	}
}

// SAM may not answer the report that a chat could not be brought back. A prompt can then bring the
// chat back while that report is still repeated; the repeats end there, and SAM is left with the
// return that worked.
func TestAGivenUpReportIsNotRepeatedOverAChatThatCameBack(t *testing.T) {
	delay, restore, start := sessionResumeDelay, restoreResumedSessionAgent, startResumedSessionAgent
	sessionResumeDelay = 50 * time.Millisecond
	defer func() {
		sessionResumeDelay, restoreResumedSessionAgent, startResumedSessionAgent = delay, restore, start
	}()
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	vm.startChat(before, "session")
	waitUntil(t, func() bool { return vm.record(before, "session").Conversation != "" }, "the conversation")

	after := vm.startAgent("success")
	var broken atomic.Bool
	broken.Store(true)
	restoreResumedSessionAgent = func(ctx context.Context, host *acp.SessionHost, agentType, conversation, attempt string) error {
		if broken.Load() {
			return errors.New("no network")
		}
		return restore(ctx, host, agentType, conversation, attempt)
	}
	startResumedSessionAgent = func(ctx context.Context, host *acp.SessionHost, agentType string) error {
		if broken.Load() {
			return errors.New("no network")
		}
		return start(ctx, host, agentType)
	}
	vm.mu.Lock()
	vm.refuseGiveUp = true
	vm.mu.Unlock()
	after.ResumeRememberedSessions()
	waitUntil(t, func() bool {
		vm.mu.Lock()
		defer vm.mu.Unlock()
		return len(vm.reports) > 0
	}, "the report that the chat was given up")

	broken.Store(false)
	after.resumeForPrompt("ws", "session")
	waitForResumes(t, after)
	if status := vm.listed(after, "session"); status != "ready" {
		t.Fatalf("the chat did not come back: %s", status)
	}
	vm.mu.Lock()
	defer vm.mu.Unlock()
	restored := slices.Index(vm.reports, "restored")
	if restored < 0 || slices.Contains(vm.reports[restored:], "given up") {
		t.Errorf("SAM was told the chat could not be started after it came back: %v", vm.reports)
	}
	if len(vm.settled) != 1 || !vm.settled[0].Restored {
		t.Errorf("SAM settled: %+v", vm.settled)
	}
}

// A chat is suspended and resumed while SAM has not yet heard that it came back, and its new agent
// is working when the report is repeated. The repeat speaks for that agent, not for the one that
// was suspended: an "idle" would end the new turn in SAM.
func TestARepeatedReturnReportSpeaksForTheChatsCurrentAgent(t *testing.T) {
	delay := sessionResumeDelay
	sessionResumeDelay = 50 * time.Millisecond
	defer func() { sessionResumeDelay = delay }()
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	vm.startChat(before, "session")
	waitUntil(t, func() bool { return vm.record(before, "session").Conversation != "" }, "the conversation")

	after := vm.startAgent("hang")
	vm.mu.Lock()
	vm.deaf = 1000
	vm.mu.Unlock()
	after.ResumeRememberedSessions()
	waitUntil(t, func() bool {
		vm.mu.Lock()
		defer vm.mu.Unlock()
		return len(vm.reports) > 0
	}, "the first report that the chat is back")
	first := after.sessionHostFor("ws:session")

	for _, step := range []struct {
		name    string
		handler http.HandlerFunc
		body    map[string]any
	}{
		{"suspend", after.handleSuspendAgentSession, nil},
		{"resume", after.handleResumeAgentSession, map[string]any{"restoreAgent": true}},
	} {
		if response := nodeManagementPOST(t, after, step.handler, "ws", "session", "/workspaces/ws/agent-sessions/session/"+step.name, step.body); response.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", step.name, response.Code, response.Body.String())
		}
	}
	if code := vm.prompt(after, "session", "next"); code != http.StatusAccepted {
		t.Fatalf("the resumed chat refused a message: %d", code)
	}
	waitUntil(t, func() bool { return vm.listed(after, "session") == "prompting" }, "the new turn")
	if current := after.sessionHostFor("ws:session"); current == nil || current == first {
		t.Fatal("the resume did not give the chat a new agent")
	}

	vm.mu.Lock()
	vm.deaf = 0
	vm.mu.Unlock()
	waitUntil(t, func() bool {
		vm.mu.Lock()
		defer vm.mu.Unlock()
		return len(vm.settled) == 1
	}, "SAM hearing that the chat came back")
	// After the return is settled, the agent's activity is reported once more: by the chat's agent
	// now, not by the stopped one, whose "idle" would end the new turn in SAM.
	time.Sleep(500 * time.Millisecond)
	if listed := vm.listed(after, "session"); listed != "prompting" {
		t.Fatalf("the new turn ended: %s", listed)
	}
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if said := vm.settledAs[0]; said.activity != "prompting" || said.promptStartedAt == nil {
		t.Errorf("the repeat said %+v for a chat that is working", said)
	}
	if last := vm.activities[len(vm.activities)-1]; last != "prompting" {
		t.Errorf("SAM was last told %q while the chat is working: %v", last, vm.activities)
	}
}
