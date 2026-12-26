package machine

import (
	"cmp"
	"context"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"time"
)

// keptReportLimit is far more than sleeping chats of a week. The rest is reported as these go.
const keptReportLimit = 500

// keptCaches are folders in a workspace's home that programs fill again by themselves.
var keptCaches = []string{".cache", ".npm/_cacache", ".gradle/caches", ".cargo/registry", "go/pkg/mod"}

// keptFiles is what SAM hears about a sleeping chat's files on this machine.
type keptFiles struct {
	WorkspaceID string    `json:"workspaceId"`
	KeptAt      time.Time `json:"keptAt"`
	Bytes       int64     `json:"bytes"`
}

// keptRules is what SAM answers. Without an answer everything stays.
type keptRules struct {
	// Forget are the workspaces, running or asleep, that no chat needs any more.
	Forget []string `json:"forget"`
	// Days is how long files are kept. Zero means that SAM said nothing.
	Days int `json:"days"`
	// DiskPercent is how full the disk may get before kept files make room.
	DiskPercent float64 `json:"diskPercent"`
}

func exists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

// sleeping returns the record of a workspace of which only the files are left, and which no other
// workspace is taking over right now.
func (m *slotManager) sleeping(workspaceID string) *Slot {
	m.mu.Lock()
	defer m.mu.Unlock()
	slot := m.slots[workspaceID]
	if slot == nil || !slot.asleep() {
		return nil
	}
	found := *slot
	return &found
}

// allSleeping lists them, longest asleep first.
func (m *slotManager) allSleeping() (out []*Slot) {
	m.mu.Lock()
	defer m.mu.Unlock()
	taken := map[string]bool{}
	for _, slot := range m.slots {
		taken[slot.Continues] = true
	}
	for id, slot := range m.slots {
		if slot.asleep() && !taken[id] {
			found := *slot
			out = append(out, &found)
		}
	}
	slices.SortFunc(out, func(a, b *Slot) int {
		return cmp.Or(a.KeptAt.Compare(b.KeptAt), cmp.Compare(a.WorkspaceID, b.WorkspaceID))
	})
	return out
}

func (m *slotManager) kept() []keptFiles {
	out := []keptFiles{}
	for _, slot := range m.allSleeping() {
		if len(out) < keptReportLimit {
			out = append(out, keptFiles{slot.WorkspaceID, slot.KeptAt, slot.KeptBytes})
		}
	}
	return out
}

// keepFiles turns a workspace whose processes are gone into kept files. The caller holds its lock.
func (m *slotManager) keepFiles(slot *Slot) error {
	if err := stripSlot(m.layout.SlotDir(slot.WorkspaceID)); err != nil {
		return err
	}
	if err := os.Remove(m.layout.SlotEnv(slot.WorkspaceID)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	// From here on these files, and not SAM's backup, are what the chat goes on with. After a power
	// cut they must not be empty.
	syscall.Sync()
	m.setAddress(slot.WorkspaceID, "")
	if err := m.change(slot.WorkspaceID, func(s *Slot) {
		*s = Slot{WorkspaceID: s.WorkspaceID, ProjectID: s.ProjectID, Repository: s.Repository, Branch: s.Branch,
			CreatedAt: s.CreatedAt, Generation: s.Generation, KeptAt: time.Now().UTC()}
	}); err != nil || slot.Continues == "" {
		return err
	}
	// The chat's files have their new name now. If this fails, tidy finds the record without a folder.
	defer m.lock(slot.Continues)()
	return m.forget(slot.Continues)
}

// stripSlot deletes what belongs to the workspace and not to the chat: its agent's databases, its
// credential helper and its sockets.
func stripSlot(dir string) error {
	return errors.Join(os.RemoveAll(filepath.Join(dir, "state")), os.RemoveAll(filepath.Join(dir, "run")),
		os.RemoveAll(filepath.Join(dir, "bin")))
}

// continueFiles moves the files of the chat's last workspace into its new one, if they are here.
// If not, the new workspace restores SAM's backup. The old record stays until the chat sleeps again,
// so that the files can go back. The caller holds the new slot's lock.
func (m *slotManager) continueFiles(ctx context.Context, slot *Slot) (*Slot, error) {
	if slot.Continues == "" {
		return slot, nil
	}
	m.takeBack(ctx, slot)
	defer m.lock(slot.Continues)()
	old := m.sleeping(slot.Continues)
	if old == nil || old.ProjectID != slot.ProjectID || !exists(m.layout.SlotDir(old.WorkspaceID)) {
		slot.Continues = ""
		return slot, m.change(slot.WorkspaceID, func(s *Slot) { s.Continues = "" })
	}
	if err := os.Rename(m.layout.SlotDir(old.WorkspaceID), m.layout.SlotDir(slot.WorkspaceID)); err != nil {
		slog.Error("machine: kept files not usable, the backup is used", "workspaceId", slot.WorkspaceID, "error", err)
		return slot, nil
	}
	slot.HasFiles = true
	return slot, m.change(slot.WorkspaceID, func(s *Slot) { s.HasFiles = true })
}

// takeBack removes what an earlier wake of the same chat left running. SAM starts another one only
// after giving that up, and stopping a workspace leaves its files with it.
func (m *slotManager) takeBack(ctx context.Context, slot *Slot) {
	for _, earlier := range m.list() {
		if earlier.Continues != slot.Continues || earlier.WorkspaceID == slot.WorkspaceID || earlier.ProjectID != slot.ProjectID {
			continue
		}
		if err := m.release(ctx, earlier); err != nil { // the new workspace then uses the backup
			slog.Error("machine: earlier wake not removed", "workspaceId", earlier.WorkspaceID, "error", err)
		}
	}
}

// release removes a workspace that SAM is done with, although its deletion never arrived here.
func (m *slotManager) release(ctx context.Context, slot *Slot) error {
	if err := m.markDeleting(slot.WorkspaceID, slot.Generation, false); err != nil {
		return err
	}
	m.cancelStart(slot.WorkspaceID)
	defer m.lock(slot.WorkspaceID)()
	return m.remove(ctx, slot.WorkspaceID)
}

// giveBack returns the files to the sleeping chat. If the chat has ended, SAM says so with its next
// answer. The caller holds the new slot's lock.
func (m *slotManager) giveBack(slot *Slot) error {
	if slot.Continues == "" {
		return nil
	}
	defer m.lock(slot.Continues)()
	from, to := m.layout.SlotDir(slot.WorkspaceID), m.layout.SlotDir(slot.Continues)
	if m.sleeping(slot.Continues) == nil || exists(to) || !exists(from) {
		return nil
	}
	if err := stripSlot(from); err != nil {
		return err
	}
	return os.Rename(from, to)
}

// tidy deletes kept files that SAM no longer wants, that are too old, or that the disk needs, and
// workspaces SAM ended while this machine was off. It never touches a chat that is in use, or
// anything the owner put on this machine.
func (m *slotManager) tidy(ctx context.Context, rules keptRules) {
	if rules.Days <= 0 || !m.tidying.TryLock() {
		return
	}
	defer m.tidying.Unlock()
	for _, slot := range m.list() {
		if ctx.Err() != nil || slot.Deleting || !slices.Contains(rules.Forget, slot.WorkspaceID) {
			continue
		}
		slog.Info("machine: SAM no longer has this workspace", "workspaceId", slot.WorkspaceID)
		if err := m.release(ctx, slot); err != nil {
			slog.Error("machine: ended workspace not removed", "workspaceId", slot.WorkspaceID, "error", err)
		}
	}
	oldest := time.Now().AddDate(0, 0, -rules.Days)
	for _, slot := range m.allSleeping() {
		switch {
		case ctx.Err() != nil:
			return
		case slices.Contains(rules.Forget, slot.WorkspaceID):
			m.discard(ctx, slot, "no longer needed")
		case slot.KeptAt.Before(oldest):
			m.discard(ctx, slot, "asleep too long")
		case !exists(m.layout.SlotDir(slot.WorkspaceID)):
			m.discard(ctx, slot, "moved on")
		case slot.KeptBytes == 0:
			m.measure(ctx, slot)
		}
	}
	for _, step := range []func(*Slot){
		func(slot *Slot) { m.dropCaches(ctx, slot) },
		func(slot *Slot) { m.discard(ctx, slot, "the disk is nearly full") },
	} {
		for _, slot := range m.allSleeping() {
			if ctx.Err() != nil || !m.crowded(rules.DiskPercent) {
				return
			}
			step(slot)
		}
	}
}

func (m *slotManager) crowded(limit float64) bool {
	used, err := m.diskPercent()
	if err != nil {
		slog.Error("machine: disk not measured", "error", err)
	}
	return err == nil && limit > 0 && used >= limit
}

// asleepLocked runs work on kept files, unless a chat took them over since they were listed.
func (m *slotManager) asleepLocked(slot *Slot, work func() error) {
	defer m.lock(slot.WorkspaceID)()
	if !slices.ContainsFunc(m.allSleeping(), func(s *Slot) bool { return s.WorkspaceID == slot.WorkspaceID }) {
		return
	}
	if err := work(); err != nil {
		slog.Error("machine: kept files not cleaned up", "workspaceId", slot.WorkspaceID, "error", err)
	}
}

func (m *slotManager) discard(ctx context.Context, slot *Slot, why string) {
	m.asleepLocked(slot, func() error {
		if err := m.change(slot.WorkspaceID, func(s *Slot) { s.Deleting = true }); err != nil {
			return err
		}
		if err := m.remove(ctx, slot.WorkspaceID); err != nil {
			return err
		}
		slog.Info("machine: kept files deleted", "workspaceId", slot.WorkspaceID, "why", why, "keptAt", slot.KeptAt)
		return nil
	})
}

func (m *slotManager) dropCaches(ctx context.Context, slot *Slot) {
	m.asleepLocked(slot, func() error {
		// The workspace could have put links here. A root never follows one out of the home.
		home, err := os.OpenRoot(filepath.Join(m.layout.SlotDir(slot.WorkspaceID), "home"))
		if err != nil {
			return err
		}
		defer home.Close()
		for _, cache := range keptCaches {
			if err := home.RemoveAll(cache); err != nil {
				return err
			}
		}
		slog.Info("machine: caches of a sleeping chat deleted", "workspaceId", slot.WorkspaceID)
		return m.count(ctx, slot)
	})
}

func (m *slotManager) measure(ctx context.Context, slot *Slot) {
	m.asleepLocked(slot, func() error { return m.count(ctx, slot) })
}

// count adds up the disk space of kept files, for the machine's page in SAM.
func (m *slotManager) count(ctx context.Context, slot *Slot) error {
	var bytes int64
	err := filepath.WalkDir(m.layout.SlotDir(slot.WorkspaceID), func(_ string, entry fs.DirEntry, err error) error {
		if err != nil || ctx.Err() != nil {
			return errors.Join(err, ctx.Err())
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if stat, ok := info.Sys().(*syscall.Stat_t); ok {
			bytes += stat.Blocks * 512
		}
		return nil
	})
	if err != nil {
		return err
	}
	return m.change(slot.WorkspaceID, func(s *Slot) { s.KeptBytes = max(bytes, 1) })
}
