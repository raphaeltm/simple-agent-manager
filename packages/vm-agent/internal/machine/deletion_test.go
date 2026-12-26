package machine

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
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
