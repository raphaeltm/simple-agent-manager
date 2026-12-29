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
	// Quiet ends whatever runs as a sleeping slot's account, and returns what it found.
	Quiet(ctx context.Context, workspaceID string) ([]process, error)
}

// Quiet lists the processes of a sleeping slot's account, which costs nothing when there are none,
// and ends the account the way its sleep did when there are any. The caller holds the slot's lock
// and has seen that it still sleeps, so no chat runs in the account.
func (a accountLauncher) Quiet(ctx context.Context, workspaceID string) ([]process, error) {
	number, err := a.number(a.layout.SlotDir(workspaceID))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	found, err := userProcesses(firstUserID + number)
	if err != nil {
		return nil, fmt.Errorf("could not list the processes of %s: %w", accountName(number), err)
	}
	if len(found) == 0 {
		return nil, nil
	}
	return found, a.kill(ctx, number) // bounded by itself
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
// started it can be traced. Each account that will not end costs up to kill's bound (about 30 s).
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
func (m *slotManager) quietOne(ctx context.Context, quieter sleepQuieter, workspaceID string) {
	defer m.lock(workspaceID)()
	if m.sleeping(workspaceID) == nil {
		return // went since it was listed
	}
	found, err := quieter.Quiet(ctx, workspaceID)
	if len(found) > 0 {
		ran := make([]string, 0, min(len(found), quietLogLimit))
		for _, p := range found[:min(len(found), quietLogLimit)] {
			ran = append(ran, fmt.Sprintf("%d %q", p.pid, p.command))
		}
		slog.Warn("machine: processes ran as a sleeping chat's account, and were ended", "workspaceId", workspaceID, "count", len(found), "processes", ran, "ended", err == nil)
	}
	if err != nil && ctx.Err() == nil { // not when the service stops
		slog.Error("machine: a sleeping chat's account could not be ended", "workspaceId", workspaceID, "error", err)
	}
}
