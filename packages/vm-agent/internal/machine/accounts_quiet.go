package machine

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
)

const (
	// quietLogLimit bounds how many of the processes found in one account a log line names.
	quietLogLimit = 20
)

// quietInterval is how often the accounts of sleeping chats are looked at; tests shorten it.
var quietInterval = slotCheckInterval

var _ sleepQuieter = accountLauncher{}

// A sleeping chat runs nothing. Its sleep ended every process of its account and took the account
// from launchd (kill), but its files stay, owned by the account, and macOS can start helpers of its
// own in the account later, such as its preferences, notification and keychain helpers. So could
// something the chat arranged to be started. Whatever runs as a sleeping account is ended: nothing
// is spared for its name or its parent, so there is nothing to imitate.

// sleepQuieter is a launcher whose sleeping slots keep an account of the machine, in which processes
// can start after the slot stopped (a Mac).
type sleepQuieter interface {
	// Quiet ends whatever runs as a sleeping slot's account, and returns the account's name and what
	// it found. The name is empty when the slot has no account here any more.
	Quiet(ctx context.Context, workspaceID string) (account string, found []process, err error)
}

// Quiet lists the processes of a sleeping slot's account, which costs nothing when there are none,
// and ends the account the way its sleep did when there are any. The caller holds the slot's lock
// and has seen that it still sleeps, so no chat runs in the account.
func (a accountLauncher) Quiet(ctx context.Context, workspaceID string) (string, []process, error) {
	number, err := a.number(a.layout.SlotDir(workspaceID))
	if errors.Is(err, os.ErrNotExist) {
		return "", nil, nil
	}
	if err != nil {
		return "", nil, err
	}
	account := accountName(number)
	found, err := userProcesses(firstUserID + number)
	if err != nil {
		return account, nil, fmt.Errorf("could not list the processes of %s: %w", account, err)
	}
	if len(found) == 0 {
		return account, nil, nil
	}
	return account, found, a.kill(ctx, number) // bounded by itself
}

// keepQuiet looks at the accounts of sleeping chats every quietInterval, for as long as the service
// runs. It needs no word from SAM: a Mac that cannot reach SAM keeps its sleeping chats quiet too.
func (m *slotManager) keepQuiet(ctx context.Context) {
	for ctx.Err() == nil {
		m.quiet(ctx)
		pause(ctx, quietInterval)
	}
}

// quiet ends what runs in the accounts of sleeping chats, and records what it found, so that what
// started it can be traced. Each account that will not end costs up to kill's bound (about 30 s). A
// slot whose lock is held is passed over until the next pass (quietOne).
func (m *slotManager) quiet(ctx context.Context) {
	quieter, ok := m.launcher.(sleepQuieter)
	if !ok {
		return
	}
	for _, slot := range m.allSleeping() {
		if ctx.Err() != nil {
			return
		}
		m.quietOne(ctx, quieter, slot.WorkspaceID)
	}
}

// quietOne holds the slot's lock, which a wake takes before it moves the files to the next
// workspace, so a chat that wakes is never ended by this. A wake leaves the old record asleep but
// moves the slot's link, so the account of a slot that woke since it was listed is not found (Quiet).
//
// It does not wait for the lock: tidy holds it while it walks or deletes the slot's kept files, which
// can take long, and waiting would hold back every other sleeping account in this pass. The slot is
// looked at again in the next pass once its lock is free. A process in its account runs until then,
// and up to one interval more (plus kill's bound for each account before it in that pass that will
// not end).
func (m *slotManager) quietOne(ctx context.Context, quieter sleepQuieter, workspaceID string) {
	busy := m.busyLock(workspaceID)
	if !busy.TryLock() {
		return // tidy, a wake or a delete has it; the next pass looks again
	}
	defer busy.Unlock()
	if m.sleeping(workspaceID) == nil {
		return // went since it was listed
	}
	account, found, err := quieter.Quiet(ctx, workspaceID)
	if err != nil && ctx.Err() != nil {
		return // the service stops
	}
	ran := make([]string, 0, min(len(found), quietLogLimit))
	for _, p := range found[:min(len(found), quietLogLimit)] {
		ran = append(ran, fmt.Sprintf("%d %q", p.pid, p.command))
	}
	switch {
	case err != nil:
		slog.Error("machine: processes may still run as a sleeping chat's account, which could not be ended", "workspaceId", workspaceID, "user", account, "count", len(found), "processes", ran, "error", err)
	case len(found) > 0:
		slog.Warn("machine: processes ran as a sleeping chat's account, and were ended", "workspaceId", workspaceID, "user", account, "count", len(found), "processes", ran)
	}
}
