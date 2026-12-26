package machine

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

const (
	firstRun  = "01MARYKF4N22B12F26BWXRN0WN"
	secondRun = "01MARZZZZZ22B12F26BWXRN0WN"
)

// withFiles creates a workspace that runs and has something to lose.
func (r *rig) withFiles(t *testing.T) (file string) {
	t.Helper()
	r.create(t, "WS1")
	eventually(t, "the workspace runs", func() bool { slot := r.slots.get("WS1"); return slot != nil && slot.HandedOver })
	file = filepath.Join(r.layout.SlotDir("WS1"), "work", "unsaved.txt")
	if err := os.WriteFile(file, []byte("work"), 0o600); err != nil {
		t.Fatal(err)
	}
	return file
}

func (r *rig) delete(t *testing.T, change map[string]string) int {
	t.Helper()
	body := deletion("WS1")
	for name, value := range change {
		body[name] = value
	}
	return call(r.http, "DELETE", "/workspaces/WS1/physical-deletion", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"), body).Code
}

func automatic(until time.Time) map[string]string {
	return map[string]string{"deletionMode": "automatic", "preservationExpiresAt": until.Format(time.RFC3339Nano)}
}

func there(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func TestADelayedDeletionSparesARestartedWorkspace(t *testing.T) {
	for _, how := range []string{"restart", "rebuild"} {
		t.Run(how, func(t *testing.T) {
			r := newRig(t, &stubLauncher{})
			file := r.withFiles(t)
			token := r.sam.management(t, "NODE1", "WS1", "user1")
			restart := map[string]string{"evictionGeneration": secondRun, "expectedEvictionGeneration": firstRun}
			if w := call(r.http, "POST", "/workspaces/WS1/"+how, "", route("WS1"), restart); w.Code != http.StatusUnauthorized || r.slots.get("WS1").Generation != "" {
				t.Fatalf("anyone can restart a workspace: %d", w.Code)
			}
			if w := call(r.http, "POST", "/workspaces/WS1/"+how, token, route("WS1"), restart); w.Code != 200 {
				t.Fatalf("%s: %d %s", how, w.Code, w.Body)
			}
			r.launcher.mu.Lock()
			last := r.launcher.hits[len(r.launcher.hits)-1]
			r.launcher.mu.Unlock()
			if last.path != "/workspaces/WS1/"+how || last.body == "" || last.auth != "Bearer "+token {
				t.Fatalf("the slot's agent got %+v", last)
			}
			// The service restarts in between: the run must be on disk.
			next := newSlotManager(r.layout, r.slots.cp, r.launcher)
			if err := next.adopt(); err != nil || next.get("WS1").Generation != secondRun {
				t.Fatalf("the run was not recorded: %v", err)
			}
			for _, old := range []string{"", firstRun} {
				if status := r.delete(t, map[string]string{"workspaceGeneration": old}); status != http.StatusConflict {
					t.Errorf("deletion of the run %q: %d", old, status)
				}
			}
			if slot := r.slots.get("WS1"); !there(file) || slot == nil || slot.Deleting || r.slots.address("WS1") == "" {
				t.Fatal("a deletion meant for an earlier run took this one")
			}
			r.slots.mu.Lock()
			refused := r.slots.deleted["WS1"]
			r.slots.mu.Unlock()
			if refused {
				t.Fatal("a refused deletion made the workspace count as deleted")
			}
			if status := r.delete(t, map[string]string{"workspaceGeneration": secondRun}); status != 200 || there(file) {
				t.Fatalf("the current run could not be deleted: %d", status)
			}
		})
	}
}

func TestAnAutomaticDeletionEndsWithItsBackup(t *testing.T) {
	r := newRig(t, &stubLauncher{removeFails: 1})
	file := r.withFiles(t)
	if status := r.delete(t, automatic(time.Now().Add(time.Second))); status != http.StatusServiceUnavailable {
		t.Fatalf("SAM was told %d for a workspace that is still there", status)
	}
	time.Sleep(1100 * time.Millisecond)
	// Docker works again, but by now the files here are the only copy.
	next := newSlotManager(r.layout, r.slots.cp, r.launcher)
	if err := next.adopt(); err != nil {
		t.Fatal(err)
	}
	for _, m := range []*slotManager{r.slots, next} {
		m.settle(context.Background())
		if address, _ := r.launcher.Address(context.Background(), "WS1"); !there(file) || address == "" {
			t.Fatal("the last copy was deleted")
		}
	}
	// SAM has a new backup and asks again.
	if status := r.delete(t, automatic(time.Now().Add(time.Hour))); status != 200 || there(file) || r.slots.get("WS1") != nil {
		t.Fatalf("a renewed deletion did not finish: %d", status)
	}
}

func TestAnAutomaticDeletionIsRepeatedWhileItsBackupLasts(t *testing.T) {
	r := newRig(t, &stubLauncher{removeFails: 1})
	file := r.withFiles(t)
	if status := r.delete(t, automatic(time.Now().Add(time.Hour))); status != http.StatusServiceUnavailable {
		t.Fatalf("first attempt: %d", status)
	}
	if w := r.create(t, "WS1"); w.Code != http.StatusConflict {
		t.Errorf("a workspace that is being deleted was created again: %d", w.Code)
	}
	r.slots.settle(context.Background())
	if there(file) || r.slots.get("WS1") != nil {
		t.Fatal("the deletion was not repeated")
	}
}

// slowLauncher works on until its context ends, like a Docker that hangs.
type slowLauncher struct{ stubLauncher }

func (l *slowLauncher) Remove(ctx context.Context, _ string) error {
	select {
	case <-ctx.Done():
	case <-time.After(5 * time.Second):
	}
	return nil // Docker finished at the very last moment; the files are next
}

func TestADeletionUnderWayEndsWithItsBackup(t *testing.T) {
	slow := &slowLauncher{}
	r := newRig(t, slow)
	slow.servers = map[string]*httptest.Server{}
	if _, _, err := r.slots.allocate(createRequest{WorkspaceID: "WS1"}); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(r.layout.SlotDir("WS1"), "unsaved.txt")
	if err := errors.Join(os.MkdirAll(filepath.Dir(file), 0o700), os.WriteFile(file, nil, 0o600)); err != nil {
		t.Fatal(err)
	}
	if err := r.slots.markDeleting("WS1", "", time.Now().Add(300*time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	if err := r.slots.remove(context.Background(), "WS1"); !errors.Is(err, errBackupExpired) || !there(file) {
		t.Fatalf("the last copy went after its backup: %v", err)
	}
	if took := time.Since(started); took > 3*time.Second {
		t.Errorf("Docker went on for %s after the permission had ended", took)
	}
	r.slots.mu.Lock() // the clean-up of this test would wait for the slow Docker
	clear(r.slots.slots)
	r.slots.mu.Unlock()
}

// The tunnel can deliver a create call after the deletion that overtook it.
func TestALateCreateDoesNotBringADeletedWorkspaceBack(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	if status := r.remove(t, "WS1"); status != http.StatusOK {
		t.Fatalf("delete: %d", status)
	}
	if w := r.create(t, "WS1"); w.Code != http.StatusConflict || r.slots.get("WS1") != nil {
		t.Errorf("a deleted workspace was created: %d", w.Code)
	}
	if w := r.create(t, "WS2"); w.Code != http.StatusAccepted {
		t.Errorf("another workspace was refused: %d", w.Code)
	}
}

func TestAPersonsDeletionDoesNotExpire(t *testing.T) {
	r := newRig(t, &stubLauncher{removeFails: 3})
	file := r.withFiles(t)
	// First automatic, then the person deletes the chat, then the automatic call arrives once more.
	for _, how := range []map[string]string{automatic(time.Now().Add(time.Second)), nil, automatic(time.Now().Add(time.Second))} {
		if status := r.delete(t, how); status != http.StatusServiceUnavailable {
			t.Fatalf("%v: %d", how, status)
		}
	}
	time.Sleep(1100 * time.Millisecond)
	r.slots.settle(context.Background())
	if there(file) || r.slots.get("WS1") != nil {
		t.Fatal("a person's deletion was not finished")
	}
}

// gatedLauncher holds the first removal until the test lets it go on.
type gatedLauncher struct {
	stubLauncher
	first            sync.Once
	entered, release chan struct{}
}

func (l *gatedLauncher) Remove(ctx context.Context, id string) error {
	l.first.Do(func() { close(l.entered); <-l.release })
	return l.stubLauncher.Remove(ctx, id)
}

func TestACreateDuringADeletionStartsNothing(t *testing.T) {
	l := &gatedLauncher{entered: make(chan struct{}), release: make(chan struct{})}
	r := newRig(t, l)
	l.servers = map[string]*httptest.Server{}
	status := make(chan int)
	go func() { status <- r.remove(t, "WS1") }()
	<-l.entered
	if w := r.create(t, "WS1"); w.Code != http.StatusConflict {
		t.Errorf("a create that arrived during the deletion was accepted: %d", w.Code)
	}
	close(l.release)
	if code := <-status; code != http.StatusOK {
		t.Fatalf("delete: %d", code)
	}
	r.startsOnly(t, &l.stubLauncher, "WS2")
}

// startsOnly creates another workspace, so that "nothing started" is not just "nothing works".
func (r *rig) startsOnly(t *testing.T, l *stubLauncher, workspace string) {
	t.Helper()
	if w := r.create(t, workspace); w.Code != http.StatusAccepted {
		t.Fatalf("another workspace was refused: %d", w.Code)
	}
	eventually(t, "the other workspace runs", func() bool { slot := r.slots.get(workspace); return slot != nil && slot.HandedOver })
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.starts != 1 || len(l.servers) != 1 {
		t.Errorf("the deleted workspace runs without a record: %d starts, %d running", l.starts, len(l.servers))
	}
}

// The create was accepted first, but the whole deletion ran before it got the workspace's lock.
func TestADeletionThatOvertakesACreateLeavesNothingRunning(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	unlock := r.slots.lock("WS1") // the create waits behind this, as behind a deletion that is faster
	if w := r.create(t, "WS1"); w.Code != http.StatusAccepted {
		t.Fatalf("create: %d", w.Code)
	}
	if err := r.slots.markDeleting("WS1", "", time.Time{}); err != nil {
		t.Fatal(err)
	}
	if err := r.slots.remove(context.Background(), "WS1"); err != nil {
		t.Fatal(err)
	}
	unlock()
	eventually(t, "the create ends", func() bool { return r.slots.startingCount() == 0 })
	r.startsOnly(t, r.launcher, "WS2")
}

// As above, but the removal failed, so the record is still there and says "being deleted".
func TestAnUnfinishedDeletionThatOvertakesACreateStartsNothing(t *testing.T) {
	r := newRig(t, &stubLauncher{removeFails: 1})
	unlock := r.slots.lock("WS1")
	if w := r.create(t, "WS1"); w.Code != http.StatusAccepted {
		t.Fatalf("create: %d", w.Code)
	}
	if err := r.slots.markDeleting("WS1", "", time.Time{}); err != nil {
		t.Fatal(err)
	}
	if err := r.slots.remove(context.Background(), "WS1"); err == nil {
		t.Fatal("the removal should fail")
	}
	unlock()
	eventually(t, "the create ends", func() bool { return r.slots.startingCount() == 0 })
	if n := r.launcher.started(); n != 0 {
		t.Errorf("a workspace that is being deleted was started %d times", n)
	}
}

// Marking and refusing are one step, so no create can come between them.
func TestMarkingADeletionRefusesCreates(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	if err := r.slots.markDeleting("WS1", "", time.Time{}); err != nil {
		t.Fatal(err)
	}
	if w := r.create(t, "WS1"); w.Code != http.StatusConflict {
		t.Errorf("a create after the mark was accepted: %d", w.Code)
	}
}
