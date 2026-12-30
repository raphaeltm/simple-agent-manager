package machine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

// asleep creates a workspace with files and puts its chat to sleep.
func (r *rig) asleep(t *testing.T, workspace string) {
	t.Helper()
	if w := r.create(t, workspace); w.Code != http.StatusAccepted {
		t.Fatalf("create %s: %d", workspace, w.Code)
	}
	r.runs(t, workspace)
	r.put(t, workspace, "home/.claude/memory", "work/node_modules/big", "home/.cache/pip/wheel", "home/.codex/auth.json", "home/.codex/sessions/1", "state/state.db")
	r.sleep(t, workspace)
}

func (r *rig) runs(t *testing.T, workspace string) {
	t.Helper()
	eventually(t, workspace+" runs", func() bool { slot := r.slots.get(workspace); return slot != nil && slot.HandedOver })
	eventually(t, "nothing is starting", func() bool { return r.slots.startingCount() == 0 })
}

func (r *rig) put(t *testing.T, workspace string, files ...string) {
	t.Helper()
	for _, file := range files {
		path := filepath.Join(r.layout.SlotDir(workspace), file)
		if err := errors.Join(os.MkdirAll(filepath.Dir(path), 0o700), os.WriteFile(path, []byte(workspace), 0o600)); err != nil {
			t.Fatal(err)
		}
	}
}

func (r *rig) sleep(t *testing.T, workspace string) {
	t.Helper()
	body := deletion(workspace)
	body["deletionMode"], body["preservationExpiresAt"] = "automatic", time.Now().Add(time.Hour).Format(time.RFC3339Nano)
	w := call(r.http, "DELETE", "/workspaces/"+workspace+"/physical-deletion", r.sam.management(t, "NODE1", workspace, "user1"), route(workspace), body)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"physicalDeleted":true`) {
		t.Fatalf("sleep: %d %s", w.Code, w.Body)
	}
}

// wake creates the chat's next workspace the way SAM does.
func (r *rig) wake(t *testing.T, workspace, last, project string) {
	t.Helper()
	w := call(r.http, "POST", "/workspaces", r.sam.management(t, "NODE1", workspace, "user1"), route(workspace),
		map[string]any{"workspaceId": workspace, "projectId": project, "callbackToken": "cb", "continuesWorkspaceId": last})
	if w.Code != http.StatusAccepted {
		t.Fatalf("wake: %d %s", w.Code, w.Body)
	}
}

func (r *rig) has(workspace, file string) bool {
	return there(filepath.Join(r.layout.SlotDir(workspace), file))
}

func (r *rig) toldOfFiles(workspace string) bool {
	env, _ := os.ReadFile(r.layout.SlotEnv(workspace))
	return strings.Contains(string(env), "WORKSPACE_FILES_KEPT=true\n")
}

func TestASleepingChatGoesOnWithItsFiles(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	r.asleep(t, "WS1")
	if address, _ := r.launcher.Address(context.Background(), "WS1"); address != "" || r.slots.get("WS1") != nil || len(r.slots.list()) != 0 {
		t.Fatal("a sleeping workspace still runs or counts")
	}
	if !r.has("WS1", "work/node_modules/big") || r.has("WS1", "state") || there(r.layout.SlotEnv("WS1")) {
		t.Fatal("the files, and only those, must stay")
	}
	if r.has("WS1", "home/.codex/auth.json") || !r.has("WS1", "home/.codex/sessions/1") {
		t.Error("the agent's sign-in, and only that, must not stay in its home")
	}
	if record, _ := os.ReadFile(r.layout.SlotFile("WS1")); strings.Contains(string(record), "cb-WS1") {
		t.Error("a credential of the old workspace is still on the disk")
	}
	r.sleep(t, "WS1") // SAM did not get the answer
	if w := r.create(t, "WS1"); w.Code != http.StatusConflict || !r.has("WS1", "work/node_modules/big") {
		t.Errorf("a late create for the sleeping workspace: %d", w.Code)
	}
	// The service starts again in between.
	next := newRigAt(t, &stubLauncher{}, r.layout)
	if err := next.slots.adopt(); err != nil {
		t.Fatal(err)
	}
	next.slots.settle(context.Background())
	if next.launcher.started() != 0 || len(next.slots.kept()) != 1 {
		t.Fatalf("after a restart: %d starts, %+v", next.launcher.started(), next.slots.kept())
	}
	next.wake(t, "WS2", "WS1", "proj-WS1")
	next.runs(t, "WS2")
	if !next.has("WS2", "work/node_modules/big") || !next.has("WS2", "home/.claude/memory") || next.has("WS1", "") || !next.toldOfFiles("WS2") {
		t.Error("the chat goes on without its files")
	}
	// And once more, under its new name.
	next.sleep(t, "WS2")
	if kept := next.slots.kept(); len(kept) != 1 || kept[0].WorkspaceID != "WS2" || there(r.layout.SlotFile("WS1")) {
		t.Errorf("asleep again: %+v", kept)
	}
	next.wake(t, "WS3", "WS2", "proj-WS1")
	next.runs(t, "WS3")
	if !next.has("WS3", "work/node_modules/big") {
		t.Error("the files did not survive the second sleep")
	}
}

func TestFilesGoOnlyToTheirOwnChat(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	r.asleep(t, "WS1")
	for name, last := range map[string][2]string{
		"OTHERPROJECT": {"WS1", "another"}, "UNKNOWN": {"WS9", "proj-WS1"}, "ESCAPES": {"../WS1", "proj-WS1"},
		"ITSELF": {"ITSELF", "proj-WS1"}, "NONE": {"", "proj-WS1"},
	} {
		r.wake(t, name, last[0], last[1])
		r.runs(t, name)
		if r.toldOfFiles(name) || r.has(name, "work/node_modules/big") || !r.has("WS1", "work/node_modules/big") {
			t.Errorf("%s got the files of WS1", name)
		}
	}
}

func TestAFailedWakeGivesTheFilesBack(t *testing.T) {
	for how, breaks := range map[string]func(*testing.T, *rig){
		"it cannot start": func(t *testing.T, r *rig) {
			r.launcher.fail = errors.New("no")
			r.wake(t, "WS2", "WS1", "proj-WS1")
			eventually(t, "it is given up", func() bool { return r.slots.get("WS2") == nil })
		},
		"the person stops it": func(t *testing.T, r *rig) {
			r.launcher.hang = true
			r.wake(t, "WS2", "WS1", "proj-WS1")
			eventually(t, "the start is under way", func() bool { return r.launcher.started() == 2 })
			r.remove(t, "WS2")
		},
		"the service restarts": func(t *testing.T, r *rig) {
			slot, _, err := r.slots.allocate(createRequest{WorkspaceID: "WS2", ProjectID: "proj-WS1", Continues: "WS1"})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := r.slots.continueFiles(context.Background(), slot); err != nil || !r.has("WS2", "work/node_modules/big") {
				t.Fatal("the files did not move", err)
			}
			r.slots = newSlotManager(r.layout, r.slots.cp, r.launcher)
			if err := r.slots.adopt(); err != nil {
				t.Fatal(err)
			}
			r.slots.tidy(context.Background(), keptRules{Days: 7, Forget: []string{"WS1"}}) // not while they are lent
			r.slots.settle(context.Background())
		},
	} {
		t.Run(how, func(t *testing.T) {
			r := newRig(t, &stubLauncher{})
			r.asleep(t, "WS1")
			breaks(t, r)
			if !r.has("WS1", "work/node_modules/big") || r.has("WS1", "state") || r.has("WS2", "") || r.slots.sleeping("WS1") == nil {
				t.Fatal("the files are lost")
			}
			r.launcher.fail, r.launcher.hang = nil, false
			if how == "the service restarts" {
				return
			}
			r.wake(t, "WS3", "WS1", "proj-WS1")
			r.runs(t, "WS3")
			if !r.has("WS3", "work/node_modules/big") {
				t.Error("the next wake does not get them")
			}
		})
	}
}

// SAM stops a wake that worked but went wrong later. Stopping leaves the workspace where it is.
func TestTheNextWakeTakesTheFilesFromAnUnfinishedOne(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	r.asleep(t, "WS1")
	r.wake(t, "WS2", "WS1", "proj-WS1")
	r.runs(t, "WS2")
	r.put(t, "WS2", "work/newer")
	r.wake(t, "FOREIGN", "WS1", "another")
	r.runs(t, "FOREIGN")
	r.remove(t, "FOREIGN")
	if r.slots.get("WS2") == nil || r.has("WS1", "") {
		t.Fatal("another project ended the chat's workspace, or left it its own files")
	}
	r.wake(t, "WS3", "WS1", "proj-WS1")
	r.runs(t, "WS3")
	if r.slots.get("WS2") != nil || r.has("WS2", "") || !r.has("WS3", "work/newer") || !r.has("WS3", "work/node_modules/big") {
		t.Error("the next wake did not get the files")
	}
	// Ending the chat from here deletes the workspace, and SAM's next answer the files.
	if err := r.slots.change("WS1", func(s *Slot) { s.KeptAt, s.KeptBytes = time.Now().AddDate(0, 0, -8), 5 }); err != nil {
		t.Fatal(err)
	}
	r.remove(t, "WS3")
	r.slots.tidy(context.Background(), keptRules{Days: 7}) // the chat used them a moment ago
	if kept := r.slots.kept(); len(kept) != 1 || kept[0].WorkspaceID != "WS1" || !r.has("WS1", "work/newer") {
		t.Fatalf("SAM must decide about the files: %+v", kept)
	}
	r.slots.tidy(context.Background(), keptRules{Days: 7, Forget: []string{"WS1"}})
	if r.has("WS1", "") || there(r.layout.SlotFile("WS1")) {
		t.Error("an ended chat left its files")
	}
}

// SAM only stops a workspace that it could not save completely. Its files are here all the same.
func TestAWakeGetsFilesThatSAMCouldNotSave(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	r.create(t, "WS1")
	r.runs(t, "WS1")
	r.put(t, "WS1", "work/unsaved")
	r.wake(t, "FOREIGN", "WS1", "another")
	r.runs(t, "FOREIGN")
	if r.slots.get("WS1") == nil || r.has("FOREIGN", "work/unsaved") {
		t.Fatal("another project ended the workspace")
	}
	r.wake(t, "WS2", "WS1", "proj-WS1")
	r.runs(t, "WS2")
	if !r.has("WS2", "work/unsaved") || !r.toldOfFiles("WS2") || r.slots.get("WS1") != nil {
		t.Error("the chat goes on without them")
	}
}

func TestTwoWakesOfOneChatDoNotWaitForEachOther(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	r.asleep(t, "WS1")
	r.slots.prepared = make(chan struct{}) // the machine has just started
	r.wake(t, "WS2", "WS1", "proj-WS1")
	r.wake(t, "WS3", "WS1", "proj-WS1")
	time.Sleep(20 * time.Millisecond) // both hold their own lock
	close(r.slots.prepared)
	r.runs(t, "WS3")
	if r.slots.get("WS2") != nil || !r.has("WS3", "work/node_modules/big") {
		t.Error("the newer one must win, with the files")
	}
}

// A sleep whose clear fails, as on a Mac where something of the account is left, keeps the chat's files
// and does not count as asleep; SAM asks again, and the next try that works finishes the sleep, so the
// chat wakes with its files.
func TestASleepWhoseClearFailsKeepsTheFilesAndFinishesOnTheNextTry(t *testing.T) {
	l := &stubLauncher{}
	r := newRig(t, l)
	r.create(t, "WS1")
	r.runs(t, "WS1")
	r.put(t, "WS1", "work/unsaved.txt")
	l.mu.Lock()
	l.removeFails = 1
	l.mu.Unlock()
	body := deletion("WS1")
	body["deletionMode"], body["preservationExpiresAt"] = "automatic", time.Now().Add(time.Hour).Format(time.RFC3339Nano)
	w := call(r.http, "DELETE", "/workspaces/WS1/physical-deletion", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"), body)
	if strings.Contains(w.Body.String(), `"physicalDeleted":true`) || r.slots.sleeping("WS1") != nil {
		t.Fatalf("a sleep whose clear failed counts as done: %d %s", w.Code, w.Body)
	}
	if !r.has("WS1", "work/unsaved.txt") {
		t.Fatal("a failed clear at sleep lost the chat's files")
	}
	r.sleep(t, "WS1") // SAM asks again, and this try works
	if r.slots.sleeping("WS1") == nil || !r.has("WS1", "work/unsaved.txt") {
		t.Fatal("the next try did not finish the sleep with the files")
	}
	r.wake(t, "WS2", "WS1", "proj-WS1")
	r.runs(t, "WS2")
	if !r.has("WS2", "work/unsaved.txt") {
		t.Error("the chat woke without its files")
	}
}

func TestDeletingAChatThatIsGoingToSleep(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	r.create(t, "WS1")
	r.runs(t, "WS1")
	if err := r.slots.markDeleting("WS1", "", true); err != nil {
		t.Fatal(err)
	}
	goes := r.slots.get("WS1")
	if err := r.slots.markDeleting("WS1", "", false); err != nil { // the person, at that moment
		t.Fatal(err)
	}
	if err := r.slots.keepFiles(goes); err == nil || r.slots.sleeping("WS1") != nil {
		t.Error("the deletion was forgotten")
	}
	if status := r.remove(t, "WS1"); status != http.StatusOK || r.has("WS1", "") || there(r.layout.SlotFile("WS1")) {
		t.Errorf("deleting it then: %d", status)
	}
}

func TestAnUnusualEndLosesNoFiles(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	r.asleep(t, "WS1")
	if _, _, err := r.slots.allocate(createRequest{WorkspaceID: "WS2", ProjectID: "proj-WS1", Continues: "WS1"}); err != nil {
		t.Fatal(err)
	}
	r.put(t, "WS2", "work/other") // the kept files never moved here
	if status := r.remove(t, "WS2"); status != http.StatusOK || !r.has("WS1", "work/node_modules/big") || r.has("WS1", "work/other") {
		t.Errorf("a wake without the files ended with %d", status)
	}
	// Something is in the way of the files.
	r.put(t, "BLOCKED", "work/other")
	r.wake(t, "BLOCKED", "WS1", "proj-WS1")
	r.runs(t, "BLOCKED")
	if r.toldOfFiles("BLOCKED") || r.slots.get("BLOCKED").Continues != "" || !r.has("WS1", "work/node_modules/big") {
		t.Error("a wake without the files must leave them alone from then on")
	}
	// Going to sleep takes several steps, and SAM's answer may come in between.
	r.create(t, "HALF")
	r.runs(t, "HALF")
	if err := r.slots.markDeleting("HALF", "", true); err != nil {
		t.Fatal(err)
	}
	r.slots.tidy(context.Background(), keptRules{Days: 7, Forget: []string{"HALF"}})
	r.slots.settle(context.Background())
	if r.slots.sleeping("HALF") == nil || !r.has("HALF", "work") {
		t.Error("a chat on its way to sleep lost its files")
	}
}

func TestKeptFilesGoWhenSAMSaysSo(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	for _, id := range []string{"OLD", "ARCHIVED", "STAYS"} {
		r.asleep(t, id)
	}
	for _, id := range []string{"RUNS", "ENDED"} { // SAM ended one while this machine was off
		r.create(t, id)
		r.runs(t, id)
	}
	if err := r.slots.change("OLD", func(s *Slot) { s.KeptAt = s.KeptAt.AddDate(0, 0, -8) }); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	r.slots.diskPercent = func() (float64, error) { return 99, nil }
	r.slots.tidy(ctx, keptRules{Forget: []string{"ARCHIVED"}, DiskPercent: 80}) // an older SAM names no days
	if len(r.slots.kept()) != 3 {
		t.Fatal("files went without SAM's rules")
	}
	r.slots.diskPercent = func() (float64, error) { return 10, nil }
	r.slots.tidy(ctx, keptRules{Forget: []string{"ARCHIVED", "ENDED"}, Days: 7, DiskPercent: 80})
	kept := r.slots.kept()
	if len(kept) != 1 || kept[0].WorkspaceID != "STAYS" || kept[0].Bytes < 1 || r.has("OLD", "") || r.has("ARCHIVED", "") || !r.has("STAYS", "home/.cache/pip/wheel") {
		t.Errorf("left: %+v", kept)
	}
	if !r.has("RUNS", "work") {
		t.Error("a running workspace lost its files")
	}
	if address, _ := r.launcher.Address(ctx, "ENDED"); address != "" || r.has("ENDED", "") || r.slots.get("ENDED") != nil {
		t.Error("an ended workspace is still here")
	}
	// The whole path: the machine reports what it keeps, and acts on the answer.
	const token = "/api/machines/NODE1/token"
	r.sam.answers = map[string]any{token: map[string]any{"callbackToken": "fresh", "kept": map[string]any{"forget": []string{"STAYS"}, "days": 7, "diskPercent": 80}}}
	if err := renewAndUpdate(ctx, r.layout, r.slots.cp, r.slots); err != nil {
		t.Fatal(err)
	}
	var asked struct {
		Kept    []keptFiles
		Running []string
	}
	if err := json.Unmarshal([]byte(r.sam.calls(token)[0].body), &asked); err != nil || len(asked.Kept) != 1 || asked.Kept[0] != kept[0] || !slices.Equal(asked.Running, []string{"RUNS"}) {
		t.Errorf("SAM heard %+v, %v", asked, err)
	}
	eventually(t, "the last kept files go", func() bool { return len(r.slots.kept()) == 0 && !r.has("STAYS", "") })
}

func TestAFullDiskTakesCachesFirstThenTheLongestAsleep(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	owners := filepath.Join(t.TempDir(), "photos")
	if err := os.MkdirAll(owners, 0o700); err != nil {
		t.Fatal(err)
	}
	for i, id := range []string{"A", "B", "C"} {
		r.asleep(t, id)
		if err := r.slots.change(id, func(s *Slot) { s.KeptAt = s.KeptAt.Add(time.Duration(i-10) * time.Hour) }); err != nil {
			t.Fatal(err)
		}
	}
	// B put a link where its cache belongs.
	link := filepath.Join(r.layout.SlotDir("B"), "home", ".npm")
	if err := errors.Join(os.Symlink(owners, link), os.MkdirAll(filepath.Join(owners, "_cacache"), 0o700)); err != nil {
		t.Fatal(err)
	}
	var steps []string
	full := func(until int) {
		steps = nil
		r.slots.diskPercent = func() (float64, error) {
			state := ""
			for _, id := range []string{"A", "B", "C"} {
				if r.has(id, "home/.cache") {
					state += id + "+"
				} else if r.has(id, "") {
					state += id
				}
			}
			steps = append(steps, state)
			if len(steps) > until {
				return 79.9, nil
			}
			return 80, nil
		}
		r.slots.tidy(context.Background(), keptRules{Days: 7, DiskPercent: 80})
	}
	full(1)
	if want := []string{"A+B+C+", "AB+C+"}; !slices.Equal(steps, want) {
		t.Errorf("a little too full: %v, want %v", steps, want)
	}
	full(5)
	if !r.has("C", "work/node_modules/big") || r.has("A", "") || r.has("B", "") || r.has("C", "home/.cache") {
		t.Errorf("much too full: %v", steps)
	}
	if !there(filepath.Join(owners, "_cacache")) {
		t.Error("a link led the clean-up out of the workspace")
	}
	r.slots.diskPercent = func() (float64, error) { return 0, errors.New("unknown") }
	r.slots.tidy(context.Background(), keptRules{Days: 7, DiskPercent: 80})
	if len(r.slots.kept()) != 1 {
		t.Error("files went although nobody knows how full the disk is")
	}
}

// A discard whose files wait for the walk of the shared places frees nothing yet: the clean-up stops
// there instead of giving up every other sleeping chat as well.
func TestAFullDiskStopsAtADiscardThatWaitsForTheWalk(t *testing.T) {
	l := &stubLauncher{}
	r := newRig(t, l)
	for i, id := range []string{"A", "B", "C"} {
		r.asleep(t, id)
		if err := r.slots.change(id, func(s *Slot) { s.KeptAt = s.KeptAt.Add(time.Duration(i-10) * time.Hour) }); err != nil {
			t.Fatal(err)
		}
	}
	l.mu.Lock()
	l.removeFails, l.walkWaits = 1, map[string]bool{"A": true}
	l.mu.Unlock()
	r.slots.diskPercent = func() (float64, error) { return 99, nil }
	r.slots.tidy(context.Background(), keptRules{Days: 7, DiskPercent: 80})
	for _, id := range []string{"B", "C"} {
		if r.slots.sleeping(id) == nil || !r.has(id, "") {
			t.Errorf("%s was given up after a discard that did not end", id)
		}
	}
	// The next tidy, while that discard has still not ended, gives up nothing more either.
	r.slots.tidy(context.Background(), keptRules{Days: 7, DiskPercent: 80})
	for _, id := range []string{"B", "C"} {
		if r.slots.sleeping(id) == nil || !r.has(id, "") {
			t.Errorf("%s was given up by a later tidy while a discard had not ended", id)
		}
	}
}

// A discard that waits for anything else than the walk, such as a mount the clear cannot undo, is
// that number's own: the clean-up goes on to the next sleeping chat.
func TestAFullDiskGoesPastADiscardThatWaitsForSomethingElse(t *testing.T) {
	l := &stubLauncher{}
	r := newRig(t, l)
	for i, id := range []string{"A", "B", "C"} {
		r.asleep(t, id)
		if err := r.slots.change(id, func(s *Slot) { s.KeptAt = s.KeptAt.Add(time.Duration(i-10) * time.Hour) }); err != nil {
			t.Fatal(err)
		}
	}
	l.mu.Lock()
	l.removeFails = 1
	l.mu.Unlock()
	r.slots.diskPercent = func() (float64, error) { return 99, nil }
	r.slots.tidy(context.Background(), keptRules{Days: 7, DiskPercent: 80})
	if !r.has("A", "") {
		t.Error("A's discard failed, and its files went anyway")
	}
	for _, id := range []string{"B", "C"} {
		if r.slots.sleeping(id) != nil || r.has(id, "") {
			t.Errorf("%s was kept on a full disk behind a discard that does not wait for the walk", id)
		}
	}
}

// noWalk is a launcher with no walk shared by every slot, as on an own Linux machine.
type noWalk struct{ launcher }

func markedForDeletion(r *rig, ids ...string) (marked []string) {
	r.slots.mu.Lock()
	defer r.slots.mu.Unlock()
	for _, id := range ids {
		if slot := r.slots.slots[id]; slot != nil && slot.Deleting {
			marked = append(marked, id)
		}
	}
	return marked
}

// Without a walk the clean-up of a full disk holds nothing back, as on main: a discard that fails does
// not keep the other sleeping chats from being given up, however many fail.
func TestAFullDiskWithoutAWalkGoesOnPastADiscardThatFailed(t *testing.T) {
	l := &stubLauncher{}
	r := newRig(t, noWalk{l})
	ids := []string{"A", "B", "C"}
	for i, id := range ids {
		r.asleep(t, id)
		if err := r.slots.change(id, func(s *Slot) { s.KeptAt = s.KeptAt.Add(time.Duration(i-10) * time.Hour) }); err != nil {
			t.Fatal(err)
		}
	}
	l.mu.Lock()
	l.removeFails = 100
	l.mu.Unlock()
	r.slots.diskPercent = func() (float64, error) { return 99, nil }
	r.slots.tidy(context.Background(), keptRules{Days: 7, DiskPercent: 80})
	if got := markedForDeletion(r, ids...); !slices.Equal(got, ids) {
		t.Errorf("marked for deletion %v, want all of them, as on main", got)
	}
	for _, id := range ids {
		if !r.has(id, "") {
			t.Errorf("%s's discard failed, and its files went anyway", id)
		}
	}
}

// On a Mac, a failure of the whole machine gives up at most stuckDiscards sleeping chats, in this tidy
// and the next; one stuck account alone holds nothing back (TestAFullDiskGoesPastADiscardThatWaitsForSomethingElse).
func TestAFullDiskWithEveryRemovalFailingGivesUpTwoChatsOnAMac(t *testing.T) {
	l := &stubLauncher{}
	r := newRig(t, l)
	ids := []string{"A", "B", "C", "D"}
	for i, id := range ids {
		r.asleep(t, id)
		if err := r.slots.change(id, func(s *Slot) { s.KeptAt = s.KeptAt.Add(time.Duration(i-10) * time.Hour) }); err != nil {
			t.Fatal(err)
		}
	}
	l.mu.Lock()
	l.removeFails = 100
	l.mu.Unlock()
	r.slots.diskPercent = func() (float64, error) { return 99, nil }
	for range 2 {
		r.slots.tidy(context.Background(), keptRules{Days: 7, DiskPercent: 80})
		if got := markedForDeletion(r, ids...); !slices.Equal(got, []string{"A", "B"}) {
			t.Fatalf("marked for deletion %v, want A and B", got)
		}
	}
}

// The machine's page shows a reading that may be seconds old. The clean-up must not go by that one.
func TestTheCleanUpStopsAsSoonAsTheDiskHasRoom(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	for i, id := range []string{"A", "B", "C"} {
		r.asleep(t, id)
		if err := r.slots.change(id, func(s *Slot) { s.KeptAt = s.KeptAt.Add(time.Duration(i-10) * time.Hour) }); err != nil {
			t.Fatal(err)
		}
	}
	real := measured
	t.Cleanup(func() { measured = real })
	measured.StatFSFunc = func(string) (*syscall.Statfs_t, error) { // each chat takes 1% of the disk
		used := uint64(78)
		for _, id := range []string{"A", "B", "C"} {
			if r.has(id, "") {
				used++
			}
		}
		return &syscall.Statfs_t{Blocks: 100, Bfree: 100 - used, Bavail: 100 - used, Bsize: 4096}, nil
	}
	r.slots.diskPercent = diskPercent
	r.slots.tidy(context.Background(), keptRules{Days: 7, DiskPercent: 80})
	if r.has("A", "") || r.has("B", "") || !r.has("C", "") {
		t.Errorf("at 81%% two chats had to go and the last had to stay: A %v, B %v, C %v", r.has("A", ""), r.has("B", ""), r.has("C", ""))
	}
}

// The list that a clean-up works through is a moment old.
func TestCleaningUpSparesAChatThatIsWakingUp(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	r.asleep(t, "WS1")
	stale := r.slots.sleeping("WS1")
	if _, _, err := r.slots.allocate(createRequest{WorkspaceID: "WS2", ProjectID: "proj-WS1", Continues: "WS1"}); err != nil {
		t.Fatal(err)
	}
	r.slots.discard(context.Background(), stale, "asleep too long")
	r.slots.dropCaches(context.Background(), stale)
	if !r.has("WS1", "work/node_modules/big") || !r.has("WS1", "home/.cache/pip/wheel") {
		t.Error("the files went while their chat was waking up")
	}
}

// SAM refuses a longer list, and the machine would then get neither its rules nor a new token.
func TestAReportOfKeptFilesStaysWithinItsLimit(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	for i := range keptReportLimit + 1 {
		id := fmt.Sprintf("WS%d", i)
		r.slots.slots[id] = &Slot{WorkspaceID: id, KeptAt: time.Now().Add(time.Duration(i) * time.Minute)}
	}
	if kept := r.slots.kept(); len(kept) != keptReportLimit || kept[0].WorkspaceID != "WS0" {
		t.Errorf("%d reported, first %q", len(kept), kept[0].WorkspaceID)
	}
}

// A workspace may do anything to its own folder, and the clean-up runs as root.
func TestCleaningUpNeverLeavesTheWorkspace(t *testing.T) {
	owners := t.TempDir()
	files := []string{filepath.Join(owners, ".cache"), filepath.Join(owners, ".codex", "auth.json")}
	if err := errors.Join(os.Mkdir(files[0], 0o700), os.Mkdir(filepath.Dir(files[1]), 0o700), os.WriteFile(files[1], nil, 0o600)); err != nil {
		t.Fatal(err)
	}
	for name, trick := range map[string]func(home string) error{
		"link": func(home string) error { return os.Symlink(owners, home) },
		"pipe": func(home string) error { return syscall.Mkfifo(home, 0o600) },
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t, &stubLauncher{})
			r.create(t, "WS1")
			r.runs(t, "WS1")
			home := filepath.Join(r.layout.SlotDir("WS1"), "home")
			if err := errors.Join(os.RemoveAll(home), trick(home)); err != nil {
				t.Fatal(err)
			}
			done := make(chan struct{})
			go func() {
				defer close(done)
				r.sleep(t, "WS1")
				full := true
				r.slots.diskPercent = func() (float64, error) { defer func() { full = false }(); return map[bool]float64{true: 90}[full], nil }
				r.slots.tidy(context.Background(), keptRules{Days: 7, DiskPercent: 80})
			}()
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("the clean-up hangs")
			}
			for _, file := range files {
				if !there(file) {
					t.Errorf("%s, outside the workspace, is gone", file)
				}
			}
			if r.slots.sleeping("WS1") == nil {
				t.Error("it did not go to sleep")
			}
		})
	}
}

func TestDeletingASleepingChatDeletesItsFiles(t *testing.T) {
	r := newRig(t, &stubLauncher{removeFails: 0})
	r.asleep(t, "WS1")
	if status := r.remove(t, "WS1"); status != http.StatusOK || r.has("WS1", "") || r.slots.sleeping("WS1") != nil {
		t.Errorf("delete: %d", status)
	}
}

func TestSlotsSeeTheSamePathAfterEveryWake(t *testing.T) {
	layout := Layout{Root: "/opt/sam"}
	m := newSlotManager(layout, newControlPlane(layout, &Identity{}), containerLauncher{layout: layout})
	at, err := m.launcher.Prepare(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	first, second := m.environment(&Slot{WorkspaceID: "WS1", ProjectID: "p"}, at), m.environment(&Slot{WorkspaceID: "WS2", ProjectID: "p"}, at)
	for i, entry := range first {
		if strings.Contains(entry, layout.SlotDir("WS1")) || (entry != second[i] && !strings.Contains(entry, "WS1")) {
			t.Errorf("%s changes with the workspace", entry)
		}
	}
	if !slices.Contains(first, "WORKSPACE_DIR=/workspaces/work") || !slices.Contains(first, "HOME=/workspaces/home") {
		t.Error("the slot does not work in its fixed folder")
	}
}
