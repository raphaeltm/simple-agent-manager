package machine

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"
)

// blockingClear's clear waits until its ctx ends, and says which number it began on.
type blockingClear struct {
	*plantedJanitor
	began chan int
}

func (j blockingClear) clear(ctx context.Context, _ accountLauncher, number int) error {
	j.began <- number
	<-ctx.Done()
	return ctx.Err()
}

// A workspace deleted while it starts cancels the start, and the deletion waits for the slot's lock,
// which the start holds while it clears an account. So the clear stops, and no further number is tried.
func TestAStartThatIsCancelledStopsClearingAccounts(t *testing.T) {
	l, _ := onAMac(t)
	if err := os.MkdirAll(l.layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	j := blockingClear{withJanitor(t), make(chan int, claimAttempts+1)}
	janitor = j
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	got := make(chan error, 1)
	go func() {
		_, err := l.Prepare(ctx, l.layout.SlotDir("A"))
		got <- err
	}()
	var first int
	select {
	case first = <-j.began:
	case <-time.After(10 * time.Second):
		t.Fatal("the start never cleared an account")
	}
	cancel()
	select {
	case err := <-got:
		if err == nil || !errors.Is(err, context.Canceled) {
			t.Fatalf("a cancelled start gave %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("a cancelled start went on clearing")
	}
	if len(j.began) != 0 {
		t.Errorf("a cancelled start tried %d more numbers", len(j.began))
	}
	if exists(l.layout.SlotDir("A")) {
		t.Error("a cancelled start kept its number")
	}
	note, waiting := l.layout.waiting(first, time.Now())
	if !waiting || note.State != stateCouldNotLook || l.layout.isRetired(first) {
		t.Errorf("after a cancelled check the note is %+v (waiting %v), retired %v", note, waiting, l.layout.isRetired(first))
	}
}

// Control: the same start, not cancelled, gets its number once the clear ends.
func TestAStartThatIsNotCancelledGetsItsNumber(t *testing.T) {
	l, _ := onAMac(t)
	if err := os.MkdirAll(l.layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	withJanitor(t)
	if _, err := l.Prepare(t.Context(), l.layout.SlotDir("A")); err != nil {
		t.Fatalf("a start that was not cancelled gave %v", err)
	}
	if !exists(l.layout.SlotDir("A")) {
		t.Error("the start has no number")
	}
}

// cancelledWhileClearing runs a start until it clears an account, cancels it, and checks that it ends
// with the cancel and tries no further number.
func cancelledWhileClearing(t *testing.T, j blockingClear, cancel func(), start func() error) {
	t.Helper()
	got := make(chan error, 1)
	go func() { got <- start() }()
	select {
	case <-j.began:
	case <-time.After(10 * time.Second):
		t.Fatal("the start never cleared an account")
	}
	cancel()
	select {
	case err := <-got:
		if err == nil || !errors.Is(err, context.Canceled) {
			t.Fatalf("a cancelled start gave %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("a cancelled start went on clearing")
	}
	if len(j.began) != 0 {
		t.Errorf("a cancelled start tried %d more numbers", len(j.began))
	}
}

// The deletion of a workspace that is starting reaches the clear: the slot manager passes the start's
// context, which cancelStart ends, to the launcher.
func TestDeletingAStartingWorkspaceStopsItsAccountClear(t *testing.T) {
	l, _ := onAMac(t)
	if err := os.MkdirAll(l.layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	j := blockingClear{withJanitor(t), make(chan int, claimAttempts+1)}
	janitor = j
	m := newSlotManager(l.layout, newControlPlane(l.layout, &Identity{}), l)
	ctx, done := m.beginStart(t.Context(), "A")
	defer done()
	cancelledWhileClearing(t, j, func() { m.cancelStart("A") }, func() error { return m.start(ctx, &Slot{WorkspaceID: "A"}) })
}

// The same for a chat's own start on a Mac, which claims its number when the slot has none yet.
func TestACancelledMacChatStartStopsItsAccountClear(t *testing.T) {
	l, _ := onAMac(t)
	if err := os.MkdirAll(l.layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	j := blockingClear{withJanitor(t), make(chan int, claimAttempts+1)}
	janitor = j
	program := fakeProgram(t, true, 0x10002) // signed with the hardened runtime, as Start requires
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	cancelledWhileClearing(t, j, cancel, func() error {
		_, err := l.Start(ctx, launchSpec{WorkspaceID: "B", EnvFile: "/nowhere", Binary: program})
		return err
	})
}
