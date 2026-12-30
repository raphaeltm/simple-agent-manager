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
// On a Mac they include what Xcode built and its simulators.
var keptCaches = []string{".cache", ".npm/_cacache", ".gradle/caches", ".cargo/registry", "go/pkg/mod",
	"Library/Caches", "Library/Developer/Xcode/DerivedData", "Library/Developer/CoreSimulator", ".cocoapods/repos"}

// injectedSignIns are files in a workspace's home that SAM writes for the agent at each start, with
// what it signs in with. The backup leaves the same ones out (homeExcludeFiles in the server package).
var injectedSignIns = []string{".codex/auth.json", ".codex/config.toml", ".vibe/config.toml"}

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
	ended := false
	err := m.change(slot.WorkspaceID, func(s *Slot) {
		if ended = !s.KeepFiles; ended {
			return
		}
		*s = Slot{WorkspaceID: s.WorkspaceID, ProjectID: s.ProjectID, Repository: s.Repository, Branch: s.Branch,
			CreatedAt: s.CreatedAt, Generation: s.Generation, KeptAt: time.Now().UTC()}
	})
	if ended {
		return errors.New("this workspace was deleted while it went to sleep")
	}
	if err != nil || slot.Continues == "" {
		return err
	}
	// The chat's files have their new name now. If this fails, tidy finds the record without a folder.
	defer m.lock(slot.Continues)()
	return m.forget(slot.Continues)
}

// stripSlot deletes what belongs to the workspace and not to the chat: its agent's databases, its
// credential helper, its sockets, the sign-ins SAM wrote for the agent, and what Xcode compiled, of
// which root has a copy (leaveBuilds).
func stripSlot(dir string) error {
	// The workspace could have put links here. A root never follows one out of the folder, and only
	// the folder itself is out of the workspace's reach: "home" is not.
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	for _, name := range injectedSignIns {
		if err := root.RemoveAll(filepath.Join("home", name)); err != nil { // an odd home must not keep the chat awake
			slog.Error("machine: sign-in of a sleeping chat not deleted", "file", name, "error", err)
		}
	}
	return errors.Join(root.RemoveAll("state"), root.RemoveAll("run"), root.RemoveAll("bin"), root.RemoveAll("cache"))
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
		return slot, m.change(slot.WorkspaceID, func(s *Slot) { s.Continues = "" })
	}
	if err := m.layout.moveSlotDir(old.WorkspaceID, slot.WorkspaceID); err != nil {
		slog.Error("machine: kept files not usable, the backup is used", "workspaceId", slot.WorkspaceID, "error", err)
		return slot, m.change(slot.WorkspaceID, func(s *Slot) { s.Continues = "" })
	}
	slot.HasFiles = true
	return slot, m.change(slot.WorkspaceID, func(s *Slot) { s.HasFiles = true })
}

// takeBack ends the workspaces this chat had before, which SAM has given up by now. It stops a
// workspace that it could not save completely, and a wake that went wrong, but does not delete them.
func (m *slotManager) takeBack(ctx context.Context, slot *Slot) {
	for _, earlier := range m.list() {
		last := earlier.WorkspaceID == slot.Continues
		// Only older ones: two wakes that waited for each other would wait for ever.
		if (!last && earlier.Continues != slot.Continues) || earlier.ProjectID != slot.ProjectID || !earlier.CreatedAt.Before(slot.CreatedAt) {
			continue
		}
		if err := m.release(ctx, earlier, last); err != nil { // the new workspace then uses the backup
			slog.Error("machine: earlier wake not removed", "workspaceId", earlier.WorkspaceID, "error", err)
		}
	}
}

// release removes a workspace that SAM is done with, although its deletion never arrived here.
func (m *slotManager) release(ctx context.Context, slot *Slot, keepFiles bool) error {
	if err := m.markDeleting(slot.WorkspaceID, slot.Generation, keepFiles); err != nil {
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
	if err := m.layout.moveSlotDir(slot.WorkspaceID, slot.Continues); err != nil {
		return err
	}
	m.handOverSamToolsPorts(slot.WorkspaceID, slot.Continues)
	// The chat worked on them until now.
	return m.change(slot.Continues, func(s *Slot) { s.KeptAt, s.KeptBytes = time.Now().UTC(), 0 })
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
		if err := m.release(ctx, slot, false); err != nil {
			slog.Error("machine: ended workspace not removed", "workspaceId", slot.WorkspaceID, "error", err)
		}
	}
	oldest := time.Now().AddDate(0, 0, -rules.Days)
	buildCaches{m.layout}.tidy(ctx, func() bool { return m.crowded(rules.DiskPercent) })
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
	// On a Mac a discard that has not ended can hold the rest back, in this tidy or a later one
	// (discarding). A launcher without a walk, on an own Linux machine, goes on to the next sleeping
	// chat whatever the last discard did.
	for _, step := range []func(*Slot) bool{
		func(slot *Slot) bool { m.dropCaches(ctx, slot); return true },
		func(slot *Slot) bool {
			if m.discarding() {
				return false
			}
			m.discard(ctx, slot, "the disk is nearly full")
			return true
		},
	} {
		for _, slot := range m.allSleeping() {
			if ctx.Err() != nil || !m.crowded(rules.DiskPercent) || !step(slot) {
				return
			}
		}
	}
}

// walkWaiter is a launcher whose removal of a slot can wait for a walk shared by every slot, the
// Mac's walk for files of released accounts.
type walkWaiter interface {
	// waitsOnWalk says whether the removal of the workspace waits for that walk, and has for less
	// than the bound of its list of folders.
	waitsOnWalk(workspaceID string, now time.Time) bool
}

// stuckDiscards is how many discards that have not ended, for any reason, hold back the clean-up of
// a full disk on a Mac. It keeps a failure of the whole machine (a clear that fails for every account)
// from marking every sleeping chat: at most this many are given up at a time. It is not 1, because
// one account that is stuck for good (a mount the clear cannot undo, say) must not stop all clean-up.
// Two stuck for good do stop it, until one settles.
const stuckDiscards = 2

// discarding says whether kept files are being deleted in a way that holds back the clean-up of a full
// disk on a Mac: a discard that waits for the walk, for up to its bound, or stuckDiscards of any kind.
// A launcher without a walk to wait for never holds it back.
func (m *slotManager) discarding() bool {
	walker, ok := m.launcher.(walkWaiter)
	if !ok {
		return false
	}
	m.mu.Lock()
	var deleting []string
	for id, slot := range m.slots {
		if slot.Deleting && !slot.KeptAt.IsZero() {
			deleting = append(deleting, id)
		}
	}
	m.mu.Unlock()
	if len(deleting) >= stuckDiscards {
		return true
	}
	now := time.Now()
	return slices.ContainsFunc(deleting, func(id string) bool { return walker.waitsOnWalk(id, now) })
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

// discard deletes kept files.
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
		root, err := os.OpenRoot(m.layout.SlotDir(slot.WorkspaceID)) // not "home": see stripSlot
		if err != nil {
			return err
		}
		defer root.Close()
		for _, cache := range keptCaches {
			// Without the few files that macOS guards: see vacate.
			if err := root.RemoveAll(filepath.Join("home", cache)); err != nil && !errors.Is(err, os.ErrPermission) {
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
	dir, err := filepath.EvalSymlinks(m.layout.SlotDir(slot.WorkspaceID))
	if err != nil {
		return err
	}
	err = filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		var info fs.FileInfo
		if err == nil {
			info, err = entry.Info()
		}
		if path != dir && errors.Is(err, os.ErrPermission) {
			return nil // a folder that macOS guards: see vacate
		}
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
