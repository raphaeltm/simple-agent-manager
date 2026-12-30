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
