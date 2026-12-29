package machine

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
)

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
	ctx, cancel := context.WithTimeout(ctx, containerRemoveTimeout)
	defer cancel()
	return found, a.kill(ctx, number)
}

// quiet ends what runs in the accounts of sleeping chats, and records what it found, so that what
// started it can be traced.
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
// workspace, so a chat that wakes is never ended by this.
func (m *slotManager) quietOne(ctx context.Context, quieter sleepQuieter, workspaceID string) {
	defer m.lock(workspaceID)()
	if m.sleeping(workspaceID) == nil || !exists(m.layout.SlotDir(workspaceID)) {
		return // woke, or went, since it was listed
	}
	found, err := quieter.Quiet(ctx, workspaceID)
	if len(found) > 0 {
		ran := make([]string, len(found))
		for i, p := range found {
			ran[i] = fmt.Sprintf("%d %q", p.pid, p.command)
		}
		slog.Warn("machine: processes ran as a sleeping chat's account, and were ended", "workspaceId", workspaceID, "count", len(found), "processes", ran, "ended", err == nil)
	}
	if err != nil {
		slog.Error("machine: a sleeping chat's account could not be ended", "workspaceId", workspaceID, "error", err)
	}
}
