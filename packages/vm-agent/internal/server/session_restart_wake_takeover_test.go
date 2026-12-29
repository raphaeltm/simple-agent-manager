package server

import (
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"
)

// A message that arrives while a chat's first start is still selecting its agent takes the agent
// over (#3374), and the start then sends nothing. On a rented VM the start has already put its first
// turn on record, so a restart in that window continues the first message. Once the message's own
// turn ends, nothing is left on record for a later restart to continue.
func TestAWakeMessageThatTakesOverTheFirstStartClosesItsTurnOnRecord(t *testing.T) {
	vm := newRentedVM(t)
	s := vm.startAgent("success")
	barrier := &wakeReadyBarrier{ready: make(chan struct{}), release: make(chan struct{})}
	s.acpConfig.ErrorReporter = barrier
	unblock := func() {
		select {
		case <-barrier.release:
		default:
			close(barrier.release)
		}
	}
	t.Cleanup(unblock)

	vm.startChat(s, "session")
	select {
	case <-barrier.ready:
	case <-time.After(10 * time.Second):
		t.Fatal("the first start never made its agent ready")
	}
	// Held between the agent becoming ready and the start's own first prompt.
	if vm.record(s, "session").TurnStartedAt == 0 {
		t.Fatal("the first start did not put its turn on record before selecting the agent")
	}
	if code := vm.prompt(s, "session", "wake"); code != http.StatusAccepted {
		t.Fatalf("the wake message was answered %d", code)
	}
	unblock()

	waitUntil(t, vm.answered(s, "session", "wake"), "the wake message's answer")
	waitUntil(t, func() bool { return vm.listed(s, "session") == "ready" }, "the chat to be ready again")
	waitUntil(t, func() bool { return vm.record(s, "session").TurnStartedAt == 0 }, "the turn to end on record")
	if told := vm.told(); slices.Contains(strings.Fields(told), "error") {
		t.Fatalf("the taken-over start was reported as a failure: SAM was told %q", told)
	}
}
