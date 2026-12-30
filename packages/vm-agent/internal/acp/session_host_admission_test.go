package acp

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
)

func reservedPrompt(t *testing.T, ended *atomic.Int32) (*SessionHost, *promptAttempt) {
	t.Helper()
	host := NewSessionHost(SessionHostConfig{GatewayConfig: GatewayConfig{
		SessionID:   "agent-session-1",
		OnTurnEnded: func(bool) { ended.Add(1) },
	}})
	promptCtx, promptCancel := context.WithCancel(host.lifecycleContext())
	t.Cleanup(promptCancel)
	attempt, ok := host.beginPromptForDelivery(promptCtx, promptCancel, "delivery-1", nil)
	if !ok {
		t.Fatal("prompt was not reserved")
	}
	return host, attempt
}

// A stop, cancel or process exit can end a reserved prompt while its turn is being put on record.
// When the completion comes first, the turn is not written (a restart would otherwise continue a
// cancelled turn) and the prompt is refused without closing the attempt a second time.
func TestAPromptEndedBeforeItsTurnIsSavedIsRefusedAndNotSaved(t *testing.T) {
	var ended atomic.Int32
	host, attempt := reservedPrompt(t, &ended)
	if !attempt.completeWith(host, "cancelled", nil, nil) {
		t.Fatal("cancel did not complete the reserved prompt")
	}

	recorded := false
	err := attempt.admitOnRecord(host, func() error {
		recorded = true
		return errors.New("disk full")
	})

	if !errors.Is(err, errPromptEndedBeforeAdmission) {
		t.Fatalf("admitOnRecord error = %v, want errPromptEndedBeforeAdmission", err)
	}
	if recorded {
		t.Fatal("a turn that had already ended was put on record")
	}
	if got := ended.Load(); got != 1 {
		t.Fatalf("turn ended %d times, want once (by the cancel)", got)
	}
}

// A record that fails closes the reserved prompt once and gives the host back. A stop that arrives
// afterwards finds nothing to complete, and no turn end is reported for a turn that never began.
func TestAFailedTurnRecordClosesThePromptOnce(t *testing.T) {
	var ended atomic.Int32
	host, attempt := reservedPrompt(t, &ended)
	saveErr := errors.New("disk full")

	if err := attempt.admitOnRecord(host, func() error { return saveErr }); !errors.Is(err, saveErr) {
		t.Fatalf("admitOnRecord error = %v, want the save error", err)
	}
	select {
	case <-attempt.done:
	default:
		t.Fatal("the refused prompt was left open")
	}
	if attempt.completeWith(host, "cancelled", nil, nil) {
		t.Fatal("a later stop completed the refused prompt again")
	}
	if got := ended.Load(); got != 0 {
		t.Fatalf("turn ended %d times for a turn that never began", got)
	}
	nextCtx, nextCancel := context.WithCancel(host.lifecycleContext())
	defer nextCancel()
	if _, ok := host.beginPromptForDelivery(nextCtx, nextCancel, "delivery-2", nil); !ok {
		t.Fatal("the host was not given back after the refusal")
	}
}

// A record that succeeds leaves the prompt open for its turn, and the turn's own end clears it.
func TestASavedTurnLeavesThePromptOpenForItsTurn(t *testing.T) {
	var ended atomic.Int32
	host, attempt := reservedPrompt(t, &ended)

	if err := attempt.admitOnRecord(host, func() error { return nil }); err != nil {
		t.Fatalf("admitOnRecord error = %v", err)
	}
	if attempt.isTerminal() {
		t.Fatal("a saved prompt was closed before its turn")
	}
	if !attempt.completeWith(host, "end_turn", nil, nil) {
		t.Fatal("the turn could not complete")
	}
	if got := ended.Load(); got != 1 {
		t.Fatalf("turn ended %d times, want once", got)
	}
}
