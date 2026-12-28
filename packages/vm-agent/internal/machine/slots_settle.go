package machine

// What a slot does when the machine's agent or SAM changes state: SAM's verdict on the machine,
// slots adopted after a restart, and slots settled back to what their records say.

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// heard records what SAM said about this machine. That it was removed is kept on disk: after a
// reboot its workspaces must not start again before SAM answers.
func (m *slotManager) heard(removed bool) {
	was := m.removed.Swap(removed)
	m.once.Do(func() { close(m.answered) })
	var err error
	if removed {
		err = writePrivate(m.layout.Removed(), nil)
	} else if was {
		err = os.Remove(m.layout.Removed())
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		slog.Error("machine: removal not recorded", "removed", removed, "error", err)
	}
}

// adopt reads the slots of the previous supervisor.
func (m *slotManager) adopt() error {
	_, err := os.Lstat(m.layout.Removed())
	m.removed.Store(err == nil)
	files, err := filepath.Glob(filepath.Join(m.layout.State(), "slots", "*.json"))
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, file := range files {
		slot := &Slot{}
		if err := readJSON(file, slot); err != nil || validWorkspaceID(slot.WorkspaceID) != nil {
			slog.Error("machine: unreadable slot record", "file", filepath.Base(file), "error", err)
			continue
		}
		if !slot.HandedOver && slot.Failure == "" && slot.KeptAt.IsZero() {
			slot.Failure = "SAM's service on it restarted at that moment"
		}
		m.slots[slot.WorkspaceID] = slot
	}
	return nil
}

// keep holds the machine to its slot records until ctx ends. It lets SAM speak first: the machine may
// have been removed while it was off.
func (m *slotManager) keep(ctx context.Context) {
	// Running slots outlived the previous service, but their chats' SAM tools listeners did not.
	// Reopening them needs no word from SAM.
	for _, slot := range m.list() {
		busy := m.busyLock(slot.WorkspaceID)
		if !slot.HandedOver || slot.Deleting || slot.Failure != "" || !busy.TryLock() {
			continue // settle checks it again
		}
		if err := m.ensureSamTools(ctx, slot.WorkspaceID); err != nil {
			slog.Warn("machine: SAM tools listeners of a running slot not reopened yet", "workspaceId", slot.WorkspaceID, "error", err)
		}
		busy.Unlock()
	}
	select {
	case <-m.answered:
	case <-time.After(firstAnswerTimeout):
	case <-ctx.Done():
	}
	for ctx.Err() == nil {
		m.settle(ctx)
		pause(ctx, slotCheckInterval)
	}
}

// settle makes every slot what its record says: running, or gone, or stopped on a removed machine.
// Slots outlive the supervisor, so after an update it finds them running; after a reboot it starts them.
func (m *slotManager) settle(ctx context.Context) {
	// What keeps the chats' SAM tools listeners to their chat may have been turned off meanwhile.
	if m.holdsSamToolsPorts() {
		_ = m.guardSamTools(ctx) // recorded; a failure closes the listeners
	}
	var all sync.WaitGroup
	for _, slot := range m.list() {
		all.Go(func() {
			busy := m.busyLock(slot.WorkspaceID)
			if !busy.TryLock() {
				return // being created or deleted right now
			}
			defer busy.Unlock()
			if err := m.settleSlot(ctx, slot.WorkspaceID); err != nil && ctx.Err() == nil {
				slog.Error("machine: slot not as it should be", "workspaceId", slot.WorkspaceID, "error", err)
			}
		})
	}
	all.Wait()
}

func (m *slotManager) settleSlot(ctx context.Context, workspaceID string) error {
	slot := m.get(workspaceID)
	if slot == nil {
		return nil
	}
	if slot.Deleting {
		return m.remove(ctx, workspaceID)
	}
	if slot.Failure != "" {
		return m.giveUp(ctx, slot)
	}
	if !slot.HandedOver {
		return nil // about to be created
	}
	if m.removed.Load() {
		m.setAddress(workspaceID, "")
		m.closeSamTools(workspaceID)
		return m.launcher.Stop(ctx, workspaceID)
	}
	address, err := m.launcher.Address(ctx, workspaceID)
	if err != nil {
		return err
	}
	if address != "" {
		m.setAddress(workspaceID, address)
		return m.ensureSamTools(ctx, workspaceID)
	}
	ended, ok := m.beginRestart()
	if !ok {
		return nil // after the update
	}
	defer ended()
	slog.Info("machine: starting a slot that is not running", "workspaceId", workspaceID)
	return m.start(ctx, slot)
}
