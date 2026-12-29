package server

import (
	"errors"
	"net/http"
	"testing"
	"time"
)

// The chat's workspace goes away while the host is set up. SAM was told the chat is coming back, and
// hears that it is not, without a report that it came back or could not be started.
func TestAChatWhoseWorkspaceGoesDuringItsReturnIsNotComingBack(t *testing.T) {
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	vm.startChat(before, "session")
	waitUntil(t, func() bool { return vm.listed(before, "session") == "ready" }, "the chat")
	after := vm.startAgent("success")
	ready := after.BeginSystemProvisioning()
	after.ResumeRememberedSessions()
	waitUntil(t, vm.returnAnnounced, "the return to be announced")
	after.removeWorkspaceRuntime("ws")
	ready(nil)
	waitForResumes(t, after)
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if vm.plainEnds != 1 || len(vm.reports) != 0 {
		t.Errorf("SAM was told %d times the chat is not coming back, and settled %v", vm.plainEnds, vm.reports)
	}
}

// The chat is suspended and resumed while SAM is still answering the report that it is back. The
// activity reported afterwards is the new agent's, which is working, not the stopped one's "idle".
func TestAChatResumedWhileItsReturnIsReportedStaysWorking(t *testing.T) {
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	vm.startChat(before, "session")
	waitUntil(t, func() bool { return vm.record(before, "session").Conversation != "" }, "the conversation")
	after := vm.startAgent("hang")
	arrived, release := make(chan struct{}), make(chan struct{})
	vm.mu.Lock()
	vm.arrived, vm.release = arrived, release
	vm.mu.Unlock()
	released := false
	defer func() {
		if !released {
			close(release)
		}
	}()
	after.ResumeRememberedSessions()
	<-arrived
	for _, step := range []struct {
		handler http.HandlerFunc
		body    map[string]any
	}{{after.handleSuspendAgentSession, nil}, {after.handleResumeAgentSession, map[string]any{"restoreAgent": true}}} {
		if w := nodeManagementPOST(t, after, step.handler, "ws", "session", "/", step.body); w.Code != http.StatusOK {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
	}
	if code := vm.prompt(after, "session", "next"); code != http.StatusAccepted {
		t.Fatalf("prompt: %d", code)
	}
	waitUntil(t, func() bool { return vm.listed(after, "session") == "prompting" }, "the new turn")
	released = true
	close(release)
	waitForResumes(t, after)
	time.Sleep(500 * time.Millisecond)
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if last := vm.activities[len(vm.activities)-1]; last != "prompting" {
		t.Errorf("SAM was last told %q while the chat is working: %v", last, vm.activities)
	}
}

// A suspended chat whose record cannot be registered again, and whose host setup then fails, is not
// told that its agent could not be started: it was put to sleep.
func TestASuspendedChatIsNotToldItCouldNotStartWhenHostSetupFails(t *testing.T) {
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	vm.startChat(before, "session")
	waitUntil(t, func() bool { return vm.listed(before, "session") == "ready" }, "the chat")
	if w := nodeManagementPOST(t, before, before.handleSuspendAgentSession, "ws", "session", "/", nil); w.Code != http.StatusOK {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	record := vm.record(before, "session")
	record.AgentType = "" // registration from the record fails
	if err := before.writeRememberedSession(record); err != nil {
		t.Fatal(err)
	}
	after := vm.startAgent("success")
	ready := after.BeginSystemProvisioning()
	after.ResumeRememberedSessions()
	ready(errors.New("docker did not come back"))
	waitForResumes(t, after)
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if len(vm.reports) != 0 {
		t.Errorf("SAM was told of a suspended chat: %v", vm.reports)
	}
}

// SAM was told the chat is coming back, and it is not. Nothing else replaces that "recovering", so the
// report that the return ended is sent again until SAM has it, within the same bound as the others.
func TestTheEndOfAReturnIsToldAgainUntilSAMHasIt(t *testing.T) {
	delay, tries := sessionResumeDelay, restartReportTries
	sessionResumeDelay, restartReportTries = time.Millisecond, 3
	defer func() { sessionResumeDelay, restartReportTries = delay, tries }()
	for name, c := range map[string]struct {
		answers []int
		want    int
	}{
		"SAM away once":              {[]int{http.StatusServiceUnavailable}, 2},
		"the token renewed":          {[]int{http.StatusUnauthorized}, 2},
		"SAM no longer has the chat": {[]int{http.StatusGone}, 1},
		"SAM away throughout":        {[]int{503, 503, 503, 503, 503}, 3},
	} {
		t.Run(name, func(t *testing.T) {
			vm := newRentedVM(t)
			before := vm.startAgent("success")
			vm.startChat(before, "session")
			waitUntil(t, func() bool { return vm.listed(before, "session") == "ready" }, "the chat")
			after := vm.startAgent("success")
			ready := after.BeginSystemProvisioning()
			after.ResumeRememberedSessions()
			waitUntil(t, vm.returnAnnounced, "the return to be announced")
			vm.mu.Lock()
			vm.endAnswers = c.answers
			vm.mu.Unlock()
			after.removeWorkspaceRuntime("ws")
			ready(nil)
			waitForResumes(t, after)
			vm.mu.Lock()
			defer vm.mu.Unlock()
			if vm.plainEnds != c.want || len(vm.reports) != 0 {
				t.Errorf("SAM was told %d times the chat is not coming back (want %d), and settled %v", vm.plainEnds, c.want, vm.reports)
			}
		})
	}
}

// The chat is put to sleep on its way back, SAM is away when told the return ended, and the owner wakes
// the chat before the report is repeated. The woken agent reports itself; the repeat would end its turn.
func TestTheEndOfAReturnIsNotRepeatedOverAChatThatWasWoken(t *testing.T) {
	delay, tries := sessionResumeDelay, restartReportTries
	sessionResumeDelay, restartReportTries = 500*time.Millisecond, 4
	defer func() { sessionResumeDelay, restartReportTries = delay, tries }()
	vm := newRentedVM(t)
	before := vm.startAgent("success")
	vm.startChat(before, "session")
	waitUntil(t, func() bool { return vm.record(before, "session").Conversation != "" }, "the conversation")
	after := vm.startAgent("success")
	ready := after.BeginSystemProvisioning()
	after.ResumeRememberedSessions()
	waitUntil(t, vm.returnAnnounced, "the return to be announced")
	if w := nodeManagementPOST(t, after, after.handleSuspendAgentSession, "ws", "session", "/", nil); w.Code != http.StatusOK {
		t.Fatalf("suspend: %d %s", w.Code, w.Body)
	}
	vm.mu.Lock()
	vm.endAnswers = []int{503, 503, 503, 503}
	vm.mu.Unlock()
	ready(nil)
	waitUntil(t, func() bool {
		vm.mu.Lock()
		defer vm.mu.Unlock()
		return vm.plainEnds == 1
	}, "SAM to be told the return ended")
	waitUntil(t, func() bool {
		w := nodeManagementPOST(t, after, after.handleResumeAgentSession, "ws", "session", "/", map[string]any{"restoreAgent": true})
		return w.Code == http.StatusOK
	}, "the chat to be woken")
	waitForResumes(t, after)
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if vm.plainEnds != 1 {
		t.Errorf("SAM was told %d times that the woken chat is not coming back", vm.plainEnds)
	}
	after.sessionHostMu.Lock()
	woken := after.sessionHosts["ws:session"] != nil
	after.sessionHostMu.Unlock()
	if !woken {
		t.Errorf("the chat was not woken")
	}
}
