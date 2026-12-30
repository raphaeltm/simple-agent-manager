//go:build !(integration && darwin)

package machine

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// launchdWorld stands in for launchd and the Mac's tools for the real janitor. As on the Mac, asking
// launchd about a user (print-disabled) or turning a job of it on makes the user a domain, and launchd
// keeps a process of the user running in it (distnoted) that it starts again when it is killed: only
// bootout ends it.
type launchdWorld struct {
	mu     sync.Mutex
	domain map[int]bool
	// missed is a process of the user that the kill did not see: only the check's own list finds it.
	missed     map[int]bool
	off        map[int][]string
	on         map[int]int // entries turned on
	unreadable map[int]bool
	mounts     map[int][]mounted
	ipcs       int // how many times the Mac's System V objects were listed
}

func (w *launchdWorld) ipcsCalls() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.ipcs
}

func newLaunchdWorld(t *testing.T) *launchdWorld {
	t.Helper()
	w := &launchdWorld{domain: map[int]bool{}, missed: map[int]bool{}, off: map[int][]string{}, on: map[int]int{}, unreadable: map[int]bool{}, mounts: map[int][]mounted{}}
	none := exec.Command("/bin/sh", "-c", "exit 1").Run() // what pgrep says when it finds nothing
	was, wasRun, wasBootOut, wasList, wasUsers, wasMounts, wasFind, wasRecords := hostOutput, hostRun, bootOut, userProcesses, processUsers, listMounts, findShared, launchdRecords
	t.Cleanup(func() {
		hostOutput, hostRun, bootOut, userProcesses, processUsers, listMounts, findShared, launchdRecords = was, wasRun, wasBootOut, wasList, wasUsers, wasMounts, wasFind, wasRecords
	})
	launchdRecords = t.TempDir()
	hostOutput = func(_ context.Context, tool string, args ...string) (string, error) {
		w.mu.Lock()
		defer w.mu.Unlock()
		switch {
		case tool == "/usr/bin/pgrep" && len(args) == 2 && args[0] == "-U":
			id, _ := strconv.Atoi(args[1])
			if w.domain[id] || w.missed[id] {
				return "4242", nil
			}
			return "", none
		case tool == "/usr/bin/ipcs":
			w.ipcs++
			return "IPC status from <running system>\n", nil
		case tool == "/bin/launchctl" && len(args) == 2 && args[0] == "print-disabled":
			id, _ := strconv.Atoi(strings.TrimPrefix(args[1], "user/"))
			w.domain[id] = true
			var jobs []string
			for _, label := range w.off[id] {
				jobs = append(jobs, label, "disabled")
			}
			for i := range w.on[id] {
				jobs = append(jobs, "com.example.on"+strconv.Itoa(i), "enabled")
			}
			list := turnedOffList(jobs...)
			if w.unreadable[id] {
				list = strings.TrimSuffix(list, "\t}\n") + "\t\t\"b\" => maybe\n\t}\n"
			}
			return strings.TrimSpace(list), nil // as hostOutput hands it on
		}
		return "", fmt.Errorf("unexpected %s %q", tool, args)
	}
	hostRun = func(_ context.Context, tool string, args ...string) error {
		w.mu.Lock()
		defer w.mu.Unlock()
		if tool == "/bin/launchctl" && len(args) == 2 && args[0] == "enable" {
			target := strings.SplitN(strings.TrimPrefix(args[1], "user/"), "/", 2)
			id, _ := strconv.Atoi(target[0])
			w.domain[id] = true
			w.off[id] = slices.DeleteFunc(w.off[id], func(label string) bool { return label == target[1] })
			w.on[id]++
		}
		return nil // ipcrm and diskutil: what they did not end the check finds
	}
	bootOut = func(_ context.Context, id int) error {
		w.mu.Lock()
		defer w.mu.Unlock()
		w.domain[id] = false
		return nil
	}
	userProcesses = func(id int) ([]process, error) {
		w.mu.Lock()
		defer w.mu.Unlock()
		if w.domain[id] {
			return []process{{pid: 40000 + id, started: 1}}, nil
		}
		return nil, nil
	}
	processUsers = func() ([]int, error) {
		w.mu.Lock()
		defer w.mu.Unlock()
		var users []int
		for id := firstUserID; id < firstUserID+accountLimit; id++ {
			if w.domain[id] || w.missed[id] {
				users = append(users, id)
			}
		}
		return users, nil
	}
	listMounts = func(id int) ([]mounted, error) {
		w.mu.Lock()
		defer w.mu.Unlock()
		return w.mounts[id], nil
	}
	findShared = func(context.Context, []string) (string, string, error) { return "", "", nil }
	return w
}

// record gives number a record in launchd, as a chat that turned a job off or on leaves.
func (w *launchdWorld) record(t *testing.T, number int) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(launchdRecords, "disabled."+strconv.Itoa(firstUserID+number)+".plist"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
}

func (w *launchdWorld) set(change func()) {
	w.mu.Lock()
	defer w.mu.Unlock()
	change()
}

// onAMacWithLaunchd is a Mac whose chats the real janitor clears and checks, against launchdWorld.
func onAMacWithLaunchd(t *testing.T) (accountLauncher, *launchdWorld) {
	t.Helper()
	w := newLaunchdWorld(t)
	l, _ := onAMac(t)
	if err := os.MkdirAll(l.layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	was, wasFiles, wasVolume := janitor, files, inventoryRoot
	janitor, files, inventoryRoot = macJanitor{}, newFileSweeper(), t.TempDir()
	t.Cleanup(func() { janitor, files, inventoryRoot = was, wasFiles, wasVolume })
	return l, w
}

// endChat removes a chat as SAM does when it is deleted: Remove, then the link.
func endChat(t *testing.T, l accountLauncher, id string) error {
	t.Helper()
	if err := l.Remove(t.Context(), id); err != nil {
		return err
	}
	return os.Remove(l.layout.SlotDir(id))
}

// A process that exists only because launchd keeps a domain for the user, made by asking launchd about
// it (from the chat itself, or another chat), is ended by the bootout that comes before every count
// that can hold or retire a number: on release, on the check before a new chat, and after a service
// start, where it kept the number's entries.
func TestALaunchdProcessAtTheStartHoldsAndRetiresNoNumber(t *testing.T) {
	t.Run("release", func(t *testing.T) {
		l, w := onAMacWithLaunchd(t)
		first := newChat(t, l, "A")
		w.set(func() { w.domain[firstUserID+first] = true })
		if err := endChat(t, l, "A"); err != nil {
			t.Fatalf("the release of a chat with only launchd's process left: %v", err)
		}
		if exists(l.layout.clearing(first)) || l.layout.isRetired(first) || w.domain[firstUserID+first] {
			t.Fatalf("the number is held or retired, or its domain stayed (%v)", w.domain[firstUserID+first])
		}
		if got := newChat(t, l, "B"); got != first {
			t.Errorf("the next chat got %d, want %d", got, first)
		}
	})
	t.Run("claim", func(t *testing.T) {
		l, w := onAMacWithLaunchd(t)
		first := newChat(t, l, "A")
		if err := endChat(t, l, "A"); err != nil {
			t.Fatal(err)
		}
		// Another chat asked launchd about the ended chat's user since.
		w.set(func() { w.domain[firstUserID+first] = true })
		if got := newChat(t, l, "B"); got != first || l.layout.isRetired(first) || exists(l.layout.clearing(first)) {
			t.Errorf("the next chat got %d (want %d), retired %v, waiting %v", got, first, l.layout.isRetired(first), exists(l.layout.clearing(first)))
		}
	})
	t.Run("service start", func(t *testing.T) {
		l, w := onAMacWithLaunchd(t)
		first := newChat(t, l, "A")
		if err := endChat(t, l, "A"); err != nil {
			t.Fatal(err)
		}
		w.set(func() { w.domain[firstUserID+first] = true })
		// The service starts: the number's process counts as running, so its entry is given back.
		if err := l.closeChats(t.Context()); err != nil {
			t.Fatal(err)
		}
		if got := newChat(t, l, "B"); got != first || l.layout.isRetired(first) || exists(l.layout.clearing(first)) {
			t.Errorf("after a service start the next chat got %d (want %d), retired %v, waiting %v", got, first, l.layout.isRetired(first), exists(l.layout.clearing(first)))
		}
	})
}

// The control: a process of the user that the kill did not end is the chat's, and holds the number.
func TestAProcessTheKillMissedHoldsTheNumber(t *testing.T) {
	t.Run("release", func(t *testing.T) {
		l, w := onAMacWithLaunchd(t)
		first := newChat(t, l, "A")
		w.set(func() { w.missed[firstUserID+first] = true })
		if err := l.Remove(t.Context(), "A"); err == nil || !strings.Contains(err.Error(), "are still running") {
			t.Fatalf("a chat whose process survived was removed: %v", err)
		}
		if note, ok := readNote(l.layout.clearing(first)); !ok || note.State != stateFound {
			t.Errorf("the number is not held: %+v", note)
		}
	})
	t.Run("claim", func(t *testing.T) {
		l, w := onAMacWithLaunchd(t)
		first := newChat(t, l, "A")
		if err := endChat(t, l, "A"); err != nil {
			t.Fatal(err)
		}
		w.set(func() { w.missed[firstUserID+first] = true })
		if got := newChat(t, l, "B"); got == first {
			t.Error("the next chat got a number whose process survived")
		}
	})
}

// What a chat left in launchd's record of it that SAM cannot undo keeps the number back, with a reason
// for each cause: the chat's deletion goes on, nothing is retired, and once an administrator cleared
// it the number is used again without anyone touching SAM's notes.
func TestLaunchdsRecordKeepsTheNumberBackAndRetiresNothing(t *testing.T) {
	causes := []struct {
		name   string
		cause  func(w *launchdWorld, id int)
		clear  func(w *launchdWorld, id int)
		reason string
	}{
		{"a label SAM does not pass to launchctl", func(w *launchdWorld, id int) { w.off[id] = []string{"com.example a"} },
			func(w *launchdWorld, id int) { w.off[id] = nil; w.on[id]++ }, "still has jobs turned off in launchd"},
		{"a list SAM cannot read", func(w *launchdWorld, id int) { w.unreadable[id] = true },
			func(w *launchdWorld, id int) { w.unreadable[id] = false }, "a list of turned-off jobs SAM cannot read"},
		{"more jobs turned off than SAM turns on", func(w *launchdWorld, id int) {
			for i := range launchdEnableLimit + 1 {
				w.off[id] = append(w.off[id], "com.example.off"+strconv.Itoa(i))
			}
		}, func(w *launchdWorld, id int) { w.on[id] += len(w.off[id]); w.off[id] = nil }, "more than the " + strconv.Itoa(launchdEnableLimit) + " SAM turns on again"},
	}
	for _, c := range causes {
		t.Run("release, "+c.name, func(t *testing.T) {
			l, w := onAMacWithLaunchd(t)
			first := newChat(t, l, "A")
			id := firstUserID + first
			w.record(t, first)
			w.set(func() { c.cause(w, id) })
			if err := endChat(t, l, "A"); err != nil {
				t.Fatalf("the chat's deletion waits: %v", err)
			}
			note, ok := readNote(l.layout.clearing(first))
			if !ok || note.State != stateFound || !strings.Contains(note.Reason, c.reason) || l.layout.isRetired(first) || w.domain[id] {
				t.Fatalf("the number is %+v (retired %v, domain %v), want held for %q", note, l.layout.isRetired(first), w.domain[id], c.reason)
			}
			if got := newChat(t, l, "B"); got == first {
				t.Fatal("the next chat got the number launchd keeps back")
			}
			// Past any bound it is still not retired.
			timePasses(t, l.layout, first, 2*clearRetireAfter)
			if got := newChat(t, l, "C"); got == first || l.layout.isRetired(first) {
				t.Fatalf("past the bound: got %d, retired %v", got, l.layout.isRetired(first))
			}
			// An administrator clears it; the next try that is due hands the number out.
			w.set(func() { c.clear(w, id) })
			timePasses(t, l.layout, first, clearRetryMax)
			if got := newChat(t, l, "D"); got != first || exists(l.layout.clearing(first)) || l.layout.isRetired(first) {
				t.Errorf("once cleared the next chat got %d, want %d", got, first)
			}
		})
		t.Run("claim, "+c.name, func(t *testing.T) {
			l, w := onAMacWithLaunchd(t)
			first := newChat(t, l, "A")
			id := firstUserID + first
			if err := endChat(t, l, "A"); err != nil {
				t.Fatal(err)
			}
			w.record(t, first)
			w.set(func() { c.cause(w, id) })
			if got := newChat(t, l, "B"); got == first {
				t.Fatal("the next chat got the number launchd keeps back")
			}
			note, ok := readNote(l.layout.clearing(first))
			if !ok || note.State != stateFound || !strings.Contains(note.Reason, c.reason) || l.layout.isRetired(first) || exists(l.layout.checking(first)) {
				t.Fatalf("the number is %+v (retired %v), want held for %q", note, l.layout.isRetired(first), c.reason)
			}
			w.set(func() { c.clear(w, id) })
			timePasses(t, l.layout, first, clearRetryMax)
			if got := newChat(t, l, "C"); got != first || exists(l.layout.clearing(first)) {
				t.Errorf("once cleared the next chat got %d, want %d", got, first)
			}
		})
	}
}

// The control: what the user made outside launchd still retires the number past the bound from when
// it was first found, before a new chat as on release.
func TestALeftoverOutsideLaunchdStillRetires(t *testing.T) {
	mount := []mounted{{point: "/private/tmp/m", from: "/dev/disk5s1"}}
	t.Run("claim", func(t *testing.T) {
		l, w := onAMacWithLaunchd(t)
		first := newChat(t, l, "A")
		if err := endChat(t, l, "A"); err != nil {
			t.Fatal(err)
		}
		w.set(func() { w.mounts[firstUserID+first] = mount })
		if got := newChat(t, l, "B"); got == first || l.layout.isRetired(first) {
			t.Fatalf("a mount of the user: the next chat got %d, retired %v; want the number waiting", got, l.layout.isRetired(first))
		}
		if err := endChat(t, l, "B"); err != nil {
			t.Fatal(err)
		}
		timePasses(t, l.layout, first, clearRetireAfter)
		if got := newChat(t, l, "C"); got == first || !l.layout.isRetired(first) {
			t.Errorf("past the bound: the next chat got %d, retired %v", got, l.layout.isRetired(first))
		}
	})
	t.Run("release", func(t *testing.T) {
		l, w := onAMacWithLaunchd(t)
		first := newChat(t, l, "A")
		w.set(func() { w.mounts[firstUserID+first] = mount })
		if err := l.Remove(t.Context(), "A"); err == nil {
			t.Fatal("a chat whose mount stayed was removed")
		}
		timePasses(t, l.layout, first, clearRetireAfter)
		if err := l.Remove(t.Context(), "A"); err != nil || !l.layout.isRetired(first) {
			t.Errorf("past the bound: %v, retired %v", err, l.layout.isRetired(first))
		}
	})
}

// A number kept back for longer than the bound for something that retires nothing does not retire on
// one sighting of what the account made: the bound starts at the first try that found such a thing.
func TestANumberHeldLongerThanTheBoundDoesNotRetireOnOneSighting(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	first := newChat(t, l, "A")
	id := firstUserID + first
	if err := endChat(t, l, "A"); err != nil {
		t.Fatal(err)
	}
	w.record(t, first)
	// The first try also sees a process that is still exiting; the next sees only launchd's record.
	w.set(func() { w.off[id] = []string{"com.example a"}; w.missed[id] = true })
	if got := newChat(t, l, "B"); got == first {
		t.Fatal("the next chat got the number launchd keeps back")
	}
	w.set(func() { w.missed[id] = false })
	timePasses(t, l.layout, first, clearRetryMax)
	if got := newChat(t, l, "B2"); got == first {
		t.Fatal("the next chat got the number launchd keeps back")
	}
	timePasses(t, l.layout, first, 2*clearRetireAfter) // held for two hours more; the next try is due
	// An administrator cleared launchd's record; the next try sees a process of the account that is
	// still exiting.
	w.set(func() { w.off[id] = nil; w.on[id]++; w.missed[id] = true })
	if got := newChat(t, l, "C"); got == first || l.layout.isRetired(first) {
		t.Fatalf("one sighting after a long hold: the next chat got %d, retired %v", got, l.layout.isRetired(first))
	}
	w.set(func() { w.missed[id] = false })
	timePasses(t, l.layout, first, clearRetryMax)
	if got := newChat(t, l, "D"); got != first {
		t.Errorf("once the process was gone the next chat got %d, want %d", got, first)
	}
}

// Before a new chat, something seen once is not final: a process still listed at the first look and gone
// at the next due try retires nothing, and the number goes back into use.
func TestWhatTheClaimSeesOnceAndIsGoneAtTheNextTryRetiresNothing(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	first := newChat(t, l, "A")
	if err := endChat(t, l, "A"); err != nil {
		t.Fatal(err)
	}
	w.set(func() { w.missed[firstUserID+first] = true })
	if got := newChat(t, l, "B"); got == first || l.layout.isRetired(first) {
		t.Fatalf("the chat got %d, retired %v", got, l.layout.isRetired(first))
	}
	w.set(func() { w.missed[firstUserID+first] = false })
	timePasses(t, l.layout, first, clearRetryMax)
	if got := newChat(t, l, "C"); got != first || l.layout.isRetired(first) || exists(l.layout.clearing(first)) {
		t.Errorf("once gone the chat got %d (want %d), retired %v", got, first, l.layout.isRetired(first))
	}
}

// launchd is asked last: what it holds lets the chat go only when every other check found nothing.
func TestALaunchdHoldWithAMountLeftKeepsTheChat(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	first := newChat(t, l, "A")
	id := firstUserID + first
	w.record(t, first)
	w.set(func() {
		w.off[id] = []string{"com.example a"}
		w.mounts[id] = []mounted{{point: "/private/tmp/m", from: "/dev/disk5s1"}}
	})
	if err := l.Remove(t.Context(), "A"); err == nil || !strings.Contains(err.Error(), "mounted") {
		t.Fatalf("a chat with a mount left went: %v", err)
	}
	timePasses(t, l.layout, first, clearRetireAfter)
	if err := l.Remove(t.Context(), "A"); err != nil || !l.layout.isRetired(first) {
		t.Errorf("past the bound the mount did not retire the number: %v, retired %v", err, l.layout.isRetired(first))
	}
}

// A note that waits delays the next check, never the end of what runs: a chat that woke while its
// number waited, then is deleted or sleeps again, has its processes ended at once.
func TestAWaitingNoteNeverStandsBeforeTheKill(t *testing.T) {
	for _, keep := range []bool{false, true} {
		t.Run(map[bool]string{false: "delete", true: "sleep"}[keep], func(t *testing.T) {
			l, w := onAMacWithLaunchd(t)
			first := newChat(t, l, "A")
			id := firstUserID + first
			w.set(func() { w.mounts[id] = []mounted{{point: "/private/tmp/m", from: "/dev/disk5s1"}} })
			if err := l.RemoveKeepingFiles(t.Context(), "A"); err == nil {
				t.Fatal("a sleep with a mount left went")
			}
			if _, waiting := l.layout.waiting(first, time.Now()); !waiting {
				t.Fatal("no waiting note")
			}
			// The chat wakes on its number and runs again.
			if got := newChat(t, l, "A"); got != first {
				t.Fatalf("the chat woke on %d", got)
			}
			w.set(func() { w.domain[id] = true })
			cleared := w.ipcsCalls()
			err := l.RemoveKeepingFiles(t.Context(), "A")
			if !keep {
				err = l.Remove(t.Context(), "A")
			}
			if err == nil || !strings.Contains(err.Error(), "is not clear yet") {
				t.Fatalf("the stop says %v, want not clear yet", err)
			}
			if w.domain[id] {
				t.Error("the chat's processes still run while its number waits")
			}
			if w.ipcsCalls() != cleared {
				t.Error("the clear and check ran again before the next try was due")
			}
		})
	}
}

// A woken chat's containers may run with no process of its user: they end too while the number waits.
func TestAWaitingNoteNeverStandsBeforeTheEndOfContainers(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	d := macDocker{l.layout}
	if err := writeJSONFile(d.settingsFile(), dockerSettings{4, 4, 60}); err != nil {
		t.Fatal(err)
	}
	first := newChat(t, l, "A")
	w.set(func() { w.mounts[firstUserID+first] = []mounted{{point: "/private/tmp/m", from: "/dev/disk5s1"}} })
	if err := l.RemoveKeepingFiles(t.Context(), "A"); err == nil {
		t.Fatal("a sleep with a mount left went")
	}
	if got := newChat(t, l, "A"); got != first {
		t.Fatalf("the chat woke on %d", got)
	}
	// Docker ended what the release asked for; the woken chat started containers, and no process of
	// its user runs.
	if err := os.Remove(d.note(first)); err != nil {
		t.Fatal(err)
	}
	if err := l.Remove(t.Context(), "A"); err == nil || !strings.Contains(err.Error(), "is not clear yet") {
		t.Fatalf("the deletion says %v, want not clear yet", err)
	}
	if project, err := os.ReadFile(d.note(first)); err != nil || !strings.Contains(string(project), composeProject("A")) {
		t.Errorf("the chat's containers were not asked to end: %q %v", project, err)
	}
	// Docker does not run here, so it did not finish: the next retry asks again.
	if note, _ := readNote(l.layout.clearing(first)); !note.RanAgain {
		t.Fatal("Docker did not finish, and the note no longer says the chat ran again")
	}
	if err := os.Remove(d.note(first)); err != nil {
		t.Fatal(err)
	}
	if err := l.Remove(t.Context(), "A"); err == nil || !exists(d.note(first)) {
		t.Fatalf("the retry says %v; Docker asked again %v", err, exists(d.note(first)))
	}
	// Once Docker has nothing of the chat (here: Docker is off), the run is done, and later retries do
	// not ask again.
	if err := errors.Join(os.Remove(d.note(first)), os.Remove(d.settingsFile())); err != nil {
		t.Fatal(err)
	}
	if err := l.Remove(t.Context(), "A"); err == nil {
		t.Fatal("the deletion went before the next try")
	}
	if note, _ := readNote(l.layout.clearing(first)); note.RanAgain {
		t.Error("the note still says the chat ran again once Docker had nothing of it")
	}
	if err := writeJSONFile(d.settingsFile(), dockerSettings{4, 4, 60}); err != nil {
		t.Fatal(err)
	}
	if err := l.Remove(t.Context(), "A"); err == nil || exists(d.note(first)) {
		t.Errorf("a retry with no run in between asked Docker again (%v)", err)
	}
}

// A note that cannot be read does not keep a woken chat's containers running.
func TestAnUnreadableNoteStillEndsContainers(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	d := macDocker{l.layout}
	if err := writeJSONFile(d.settingsFile(), dockerSettings{4, 4, 60}); err != nil {
		t.Fatal(err)
	}
	first := newChat(t, l, "A")
	w.set(func() { w.mounts[firstUserID+first] = []mounted{{point: "/private/tmp/m", from: "/dev/disk5s1"}} })
	if err := l.RemoveKeepingFiles(t.Context(), "A"); err == nil {
		t.Fatal("a sleep with a mount left went")
	}
	if got := newChat(t, l, "A"); got != first {
		t.Fatalf("the chat woke on %d", got)
	}
	if err := errors.Join(os.Remove(d.note(first)), os.WriteFile(l.layout.clearing(first), []byte("{not json"), 0o600)); err != nil {
		t.Fatal(err)
	}
	if err := l.Remove(t.Context(), "A"); err == nil || !exists(d.note(first)) {
		t.Errorf("the deletion says %v; containers asked to end %v", err, exists(d.note(first)))
	}
}

// A try that ends what the chat ran clears the mark that it ran again.
func TestATryClearsTheMarkThatTheChatRanAgain(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	first := newChat(t, l, "A")
	w.set(func() { w.mounts[firstUserID+first] = []mounted{{point: "/private/tmp/m", from: "/dev/disk5s1"}} })
	if err := l.RemoveKeepingFiles(t.Context(), "A"); err == nil {
		t.Fatal("a sleep with a mount left went")
	}
	if got := newChat(t, l, "A"); got != first {
		t.Fatalf("the chat woke on %d", got)
	}
	if note, _ := readNote(l.layout.clearing(first)); !note.RanAgain {
		t.Fatal("the wake did not mark that the chat ran again")
	}
	timePasses(t, l.layout, first, clearRetryMax)
	if err := l.Remove(t.Context(), "A"); err == nil {
		t.Fatal("a deletion with a mount left went")
	}
	if note, _ := readNote(l.layout.clearing(first)); note.RanAgain {
		t.Error("the try's release did not clear the mark")
	}
}

// A chat that woke on a waiting number restarts the count of tries that found what the account made:
// two sightings with hours of the chat's own work between them do not retire the number.
func TestAWakeRestartsTheCountTowardsRetiring(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	first := newChat(t, l, "A")
	id := firstUserID + first
	w.set(func() { w.missed[id] = true }) // still exiting when the sleep looks
	if err := l.RemoveKeepingFiles(t.Context(), "A"); err == nil {
		t.Fatal("a sleep with a process left went")
	}
	w.set(func() { w.missed[id] = false })
	if got := newChat(t, l, "A"); got != first {
		t.Fatalf("the chat woke on %d", got)
	}
	timePasses(t, l.layout, first, 3*clearRetireAfter) // the chat ran for three hours
	w.set(func() { w.missed[id] = true })              // and a process is still exiting at its end
	if err := l.Remove(t.Context(), "A"); err == nil || l.layout.isRetired(first) {
		t.Fatalf("the deletion says %v, retired %v; want the number waiting", err, l.layout.isRetired(first))
	}
}

// A chat that sleeps keeps its number, so launchd's record keeps nothing back: no note, and the
// release when the chat ends looks again.
func TestASleepHeldOnlyByLaunchdLeavesNoNote(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	first := newChat(t, l, "A")
	id := firstUserID + first
	w.record(t, first)
	w.set(func() { w.off[id] = []string{"com.example a"} })
	if err := l.RemoveKeepingFiles(t.Context(), "A"); err != nil || exists(l.layout.clearing(first)) {
		t.Fatalf("the sleep says %v, note %v", err, exists(l.layout.clearing(first)))
	}
	if got := newChat(t, l, "A"); got != first {
		t.Fatalf("the chat woke on %d", got)
	}
	w.set(func() { w.domain[id] = true })
	if err := endChat(t, l, "A"); err != nil || w.domain[id] {
		t.Fatalf("the deletion says %v, processes left %v", err, w.domain[id])
	}
	if note, ok := readNote(l.layout.clearing(first)); !ok || !strings.Contains(note.Reason, "still has jobs turned off") {
		t.Errorf("after the deletion the number is %+v (%v), want held by launchd", note, ok)
	}
}

// Numbers kept back below free ones do not use up a new chat's attempts.
func TestNumbersKeptBackDoNotKeepANewChatFromFreeOnes(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	for _, id := range []string{"A", "B", "C"} {
		newChat(t, l, id)
	}
	for number, id := range []string{"A", "B", "C"} {
		w.record(t, number)
		w.set(func() { w.off[firstUserID+number] = []string{"com.example a"} })
		if err := endChat(t, l, id); err != nil {
			t.Fatal(err)
		}
		timePasses(t, l.layout, number, clearRetryMax) // each one's next try is due
	}
	if got := newChat(t, l, "D"); got != claimAttempts {
		t.Errorf("the chat got %d, want %d", got, claimAttempts)
	}
	tried := 0
	for number := range claimAttempts {
		if note, _ := readNote(l.layout.clearing(number)); note.Attempts > 1 {
			tried++
		}
	}
	if tried != 1 {
		t.Errorf("%d numbers kept back were tried, want 1", tried)
	}
}

// Only a note whose next try is due makes a number one to try: a held number below a clear one is
// tried by one chat, and the next chat reaches the clear one behind it.
func TestAClearNumberBehindAHeldOneIsReachedByTheNextChat(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	for _, id := range []string{"A", "B"} {
		newChat(t, l, id)
	}
	for number, id := range []string{"A", "B"} {
		w.record(t, number)
		w.set(func() { w.off[firstUserID+number] = []string{"com.example a"} })
		if err := endChat(t, l, id); err != nil {
			t.Fatal(err)
		}
	}
	// An administrator turned 1's jobs on again; 0 stays held. Both notes are due.
	w.set(func() { w.off[firstUserID+1] = nil; w.on[firstUserID+1]++ })
	timePasses(t, l.layout, 0, clearRetryMax)
	timePasses(t, l.layout, 1, clearRetryMax)
	if got := newChat(t, l, "C"); got == 0 || got == 1 {
		t.Fatalf("the first chat got %d, want a free number after trying held 0", got)
	}
	if note, _ := readNote(l.layout.clearing(0)); note.Attempts < 2 {
		t.Fatalf("the first chat did not try held 0: %+v", note)
	}
	// The next chat comes once held 0 is due again too: the number whose last try is the oldest goes
	// first, so the clear one behind it is reached.
	timePasses(t, l.layout, 0, clearRetryMax)
	if got := newChat(t, l, "D"); got != 1 || exists(l.layout.clearing(1)) {
		t.Errorf("the next chat got %d, want the clear number 1 behind held 0", got)
	}
	if _, ok := readNote(l.layout.clearing(0)); !ok {
		t.Error("held 0 is no longer noted")
	}
}

// A held number tried longest ago, above a free one, never hides a clear noted number below the free
// one: only noted numbers below the lowest free number take turns.
func TestAHeldNumberAboveAFreeOneDoesNotHideAClearOneBelow(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	for _, id := range []string{"A", "B", "C"} {
		newChat(t, l, id)
	}
	// 2 is held first, so its last try is the oldest; then 0 is held; 1 goes clear.
	for _, c := range []struct {
		number int
		id     string
	}{{2, "C"}, {0, "A"}} {
		w.record(t, c.number)
		w.set(func() { w.off[firstUserID+c.number] = []string{"com.example a"} })
		if err := endChat(t, l, c.id); err != nil {
			t.Fatal(err)
		}
	}
	if err := endChat(t, l, "B"); err != nil || l.layout.noted(1) {
		t.Fatalf("1 did not go clear: %v", err)
	}
	w.set(func() { w.off[firstUserID+0] = nil; w.on[firstUserID+0]++ }) // 0 is clear now
	timePasses(t, l.layout, 0, clearRetryMax)
	timePasses(t, l.layout, 2, 2*clearRetryMax)
	if got := newChat(t, l, "D"); got != 0 || l.layout.noted(0) {
		t.Errorf("the next chat got %d, want the clear noted 0 below free 1", got)
	}
}

// A due noted number that claim refuses for another reason (here: Docker may still hold something of
// it) is never the one that takes its turn, and never goes to a chat.
func TestADueNumberClaimRefusesDoesNotTakeTheTurn(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	for _, id := range []string{"A", "B", "C"} {
		newChat(t, l, id)
	}
	for number, id := range []string{"A", "B"} {
		w.record(t, number)
		w.set(func() { w.off[firstUserID+number] = []string{"com.example a"} })
		if err := endChat(t, l, id); err != nil {
			t.Fatal(err)
		}
	}
	w.set(func() { w.off[firstUserID+0], w.off[firstUserID+1] = nil, nil })
	timePasses(t, l.layout, 0, 2*clearRetryMax) // 0 tried longest ago
	timePasses(t, l.layout, 1, clearRetryMax)
	d := macDocker{l.layout}
	if err := errors.Join(writeJSONFile(d.settingsFile(), dockerSettings{4, 4, 60}), os.MkdirAll(d.unfinished(), 0o700), os.WriteFile(d.note(0), []byte("chat-x\n"), 0o600)); err != nil {
		t.Fatal(err)
	}
	if got := newChat(t, l, "D"); got != 1 {
		t.Errorf("the next chat got %d, want 1 (0 is held by Docker)", got)
	}
}

// launchd's list is read up to launchdListLimit bytes: a longer one holds the number with its own
// reason, which says how to get it back.
func TestALaunchdListLongerThanSAMReadsHoldsTheNumber(t *testing.T) {
	was := launchdListLimit
	t.Cleanup(func() { launchdListLimit = was })
	launchdListLimit = minLaunchdListLimit
	for _, c := range []struct {
		name string
		on   int
		held bool
	}{
		{"just under, nothing turned off", 100, false},
		{"over", 200, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := newLaunchdWorld(t)
			w.record(t, 3)
			w.set(func() { w.on[5203] = c.on })
			out, _ := hostOutput(t.Context(), "/bin/launchctl", "print-disabled", "user/5203")
			if (len(out) > launchdListLimit) != c.held {
				t.Fatalf("the list is %d bytes against %d: the case does not test the limit", len(out), launchdListLimit)
			}
			if err := turnOnAgain(t.Context(), "5203"); err != nil {
				t.Fatal(err)
			}
			err := turnedOffLeft(t.Context(), accountName(3), "5203")
			if c.held != onlyHeldByLaunchd(err) || (c.held && !strings.Contains(err.Error(), "longer than the") || !c.held && err != nil) {
				t.Fatalf("the check says %v", err)
			}
			if c.held && (!strings.Contains(err.Error(), "restart the Mac") || !strings.Contains(err.Error(), "disabled.5203.plist")) {
				t.Errorf("the reason gives no way back: %v", err)
			}
		})
	}
}

// limitedOutput keeps at most the limit, says whether all of it fit, and lets the command end.
func TestLimitedOutputKeepsTheLimitAndSaysWhetherAllFit(t *testing.T) {
	for _, c := range []struct {
		size  int
		whole bool
	}{{4096, true}, {4097, false}, {1 << 20, false}} {
		out, whole, err := limitedOutput(t.Context(), 4096, "/bin/sh", "-c", "head -c "+strconv.Itoa(c.size)+" /dev/zero | tr '\\0' x")
		if err != nil || whole != c.whole || len(out) != min(c.size, 4096) {
			t.Errorf("%d bytes: %d kept, whole %v, %v", c.size, len(out), whole, err)
		}
	}
}

func TestTheLaunchdListLimitHasADefaultAndLimits(t *testing.T) {
	for value, want := range map[string]int{
		"": 1 << 20, "4096": 4096, "67108864": 64 << 20, "4095": 1 << 20, "67108865": 1 << 20, "big": 1 << 20,
	} {
		if got := countSetting(launchdListLimitEnv, value, defaultLaunchdListLimit, minLaunchdListLimit, maxLaunchdListLimit); got != want {
			t.Errorf("%q gives %d, want %d", value, got, want)
		}
	}
	if launchdListLimit != 1<<20 {
		t.Errorf("the service reads %d bytes", launchdListLimit)
	}
}

// A try's release clears the mark that the chat ran again even when Docker did not finish: the next
// retry still asks Docker, because its own note for the number says it did not.
func TestARetryAsksDockerAgainWhileItsAskIsUnfinished(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	d := macDocker{l.layout}
	if err := writeJSONFile(d.settingsFile(), dockerSettings{4, 4, 60}); err != nil {
		t.Fatal(err)
	}
	first := newChat(t, l, "A")
	w.set(func() { w.mounts[firstUserID+first] = []mounted{{point: "/private/tmp/m", from: "/dev/disk5s1"}} })
	if err := l.RemoveKeepingFiles(t.Context(), "A"); err == nil {
		t.Fatal("a sleep with a mount left went")
	}
	if got := newChat(t, l, "A"); got != first {
		t.Fatalf("the chat woke on %d", got)
	}
	timePasses(t, l.layout, first, clearRetryMax)
	// The due try: its release asks Docker, which does not run here, so it does not finish.
	if err := l.Remove(t.Context(), "A"); err == nil {
		t.Fatal("a deletion with a mount left went")
	}
	if note, _ := readNote(l.layout.clearing(first)); note.RanAgain || !d.mayHold(first) {
		t.Fatalf("after the try: ran again %v, Docker unfinished %v; want false, true", note.RanAgain, d.mayHold(first))
	}
	if err := os.Remove(d.note(first)); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(d.unfinished(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(d.note(first), []byte("other\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := l.Remove(t.Context(), "A"); err == nil {
		t.Fatal("the retry went before the next try")
	}
	if project, _ := os.ReadFile(d.note(first)); !strings.Contains(string(project), composeProject("A")) {
		t.Errorf("the retry did not ask Docker again while its ask was unfinished: %q", project)
	}
}

// When every number is noted or refused and the only due one has a port of its block held, that one
// still goes to a new chat, as freeNumber gives a held block out last: a program holding ports cannot
// refuse every new chat.
func TestAHeldBlockOnTheOnlyDueNumberStillGoesOut(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	first := newChat(t, l, "A")
	w.record(t, first)
	w.set(func() { w.off[firstUserID+first] = []string{"com.example a"} })
	if err := endChat(t, l, "A"); err != nil {
		t.Fatal(err)
	}
	w.set(func() { w.off[firstUserID+first] = nil; w.on[firstUserID+first]++ })
	timePasses(t, l.layout, first, clearRetryMax)
	for number := range accountLimit {
		if number != first {
			if err := writeNote(l.layout.retired(number), accountNote{Since: time.Now(), Reason: "test"}); err != nil {
				t.Fatal(err)
			}
		}
	}
	held, err := net.Listen("tcp4", loopbackPort(samToolsPortsOf(first)[0]))
	if err != nil {
		t.Skipf("a port of block %d is in use on this host: %v", first, err)
	}
	t.Cleanup(func() { _ = held.Close() })
	if got := newChat(t, l, "B"); got != first {
		t.Errorf("the chat got %d, want %d with its block held", got, first)
	}
}

// A due noted number whose SAM tools ports another program holds does not go before a free number
// with no note above it.
func TestADueNumberWithItsBlockHeldDoesNotGoBeforeAFreeOne(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	for _, id := range []string{"A", "B"} {
		newChat(t, l, id)
	}
	w.record(t, 0)
	w.set(func() { w.off[firstUserID+0] = []string{"com.example a"} })
	if err := endChat(t, l, "A"); err != nil {
		t.Fatal(err)
	}
	if err := endChat(t, l, "B"); err != nil || l.layout.noted(1) {
		t.Fatalf("1 did not go clear: %v", err)
	}
	w.set(func() { w.off[firstUserID+0] = nil; w.on[firstUserID+0]++ }) // 0 is clear and due
	timePasses(t, l.layout, 0, clearRetryMax)
	held, err := net.Listen("tcp4", loopbackPort(samToolsPortsOf(0)[0]))
	if err != nil {
		t.Skipf("a port of block 0 is in use on this host: %v", err)
	}
	t.Cleanup(func() { _ = held.Close() })
	if got := newChat(t, l, "C"); got != 1 {
		t.Errorf("the chat got %d, want the free 1 (0's block is held)", got)
	}
}

// A process of the chat's user that runs while its number waits has the chat's containers ended
// too, even when the chat did not run again since the note.
func TestAProcessWhileTheNumberWaitsEndsContainersToo(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	d := macDocker{l.layout}
	if err := writeJSONFile(d.settingsFile(), dockerSettings{4, 4, 60}); err != nil {
		t.Fatal(err)
	}
	first := newChat(t, l, "A")
	w.set(func() { w.mounts[firstUserID+first] = []mounted{{point: "/private/tmp/m", from: "/dev/disk5s1"}} })
	if err := l.RemoveKeepingFiles(t.Context(), "A"); err == nil {
		t.Fatal("a sleep with a mount left went")
	}
	if got := newChat(t, l, "A"); got != first {
		t.Fatalf("the chat woke on %d", got)
	}
	timePasses(t, l.layout, first, clearRetryMax)
	if err := l.Remove(t.Context(), "A"); err == nil {
		t.Fatal("a deletion with a mount left went")
	}
	// Docker finished, and the try cleared the mark that the chat ran again; then a process of the
	// user runs.
	if err := os.Remove(d.note(first)); err != nil {
		t.Fatal(err)
	}
	if note, _ := readNote(l.layout.clearing(first)); note.RanAgain {
		t.Fatal("the try did not clear the mark")
	}
	w.set(func() { w.domain[firstUserID+first] = true })
	if err := l.Remove(t.Context(), "A"); err == nil {
		t.Fatal("the retry went before the next try")
	}
	if project, _ := os.ReadFile(d.note(first)); !strings.Contains(string(project), composeProject("A")) {
		t.Errorf("a process ran, and the chat's containers were not asked to end: %q", project)
	}
}

// A kill that fails keeps the mark that the chat ran again, even when Docker finished: the next
// retry ends what runs again.
func TestAFailedKillKeepsTheMarkThatTheChatRanAgain(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	first := newChat(t, l, "A")
	id := firstUserID + first
	w.set(func() { w.mounts[id] = []mounted{{point: "/private/tmp/m", from: "/dev/disk5s1"}} })
	if err := l.RemoveKeepingFiles(t.Context(), "A"); err == nil {
		t.Fatal("a sleep with a mount left went")
	}
	if got := newChat(t, l, "A"); got != first {
		t.Fatalf("the chat woke on %d", got)
	}
	// Docker is off here, so it has nothing of the chat. A process runs, and listing again fails.
	listed := userProcesses
	looks := 0
	userProcesses = func(uid int) ([]process, error) {
		if uid != id {
			return listed(uid)
		}
		if looks++; looks == 1 {
			return []process{{pid: 40000 + uid, started: 1}}, nil
		}
		return nil, errors.New("the list is not there")
	}
	t.Cleanup(func() { userProcesses = listed })
	if err := l.Remove(t.Context(), "A"); err == nil {
		t.Fatal("the deletion went with the kill failed")
	}
	if note, _ := readNote(l.layout.clearing(first)); !note.RanAgain {
		t.Error("the kill failed, and the note no longer says the chat ran again")
	}
}

// The pick of a due number whose block is held, made when no number is otherwise free, still refuses
// what claim refuses (here: Docker may still hold something of it): the chat is told there is no room.
func TestTheLastPickStillRefusesWhatClaimRefuses(t *testing.T) {
	l, w := onAMacWithLaunchd(t)
	first := newChat(t, l, "A")
	w.record(t, first)
	w.set(func() { w.off[firstUserID+first] = []string{"com.example a"} })
	if err := endChat(t, l, "A"); err != nil {
		t.Fatal(err)
	}
	w.set(func() { w.off[firstUserID+first] = nil; w.on[firstUserID+first]++ })
	timePasses(t, l.layout, first, clearRetryMax)
	for number := range accountLimit {
		if number != first {
			if err := writeNote(l.layout.retired(number), accountNote{Since: time.Now(), Reason: "test"}); err != nil {
				t.Fatal(err)
			}
		}
	}
	d := macDocker{l.layout}
	if err := errors.Join(writeJSONFile(d.settingsFile(), dockerSettings{4, 4, 60}), os.MkdirAll(d.unfinished(), 0o700), os.WriteFile(d.note(first), []byte("chat-x\n"), 0o600)); err != nil {
		t.Fatal(err)
	}
	held, err := net.Listen("tcp4", loopbackPort(samToolsPortsOf(first)[0]))
	if err != nil {
		t.Skipf("a port of block %d is in use on this host: %v", first, err)
	}
	t.Cleanup(func() { _ = held.Close() })
	if at, err := l.Prepare(t.Context(), l.layout.SlotDir("B")); err == nil {
		t.Errorf("the chat got %d, which Docker may still hold", at.UserID-firstUserID)
	}
}

// A deletion waits for the walk only while its release asks for one, and only up to the list's bound,
// counted from when its number began to wait if that was earlier.
func TestADeletionWaitsForTheWalkUpToTheListsBound(t *testing.T) {
	l, _ := onAMacWithLaunchd(t)
	was := files
	t.Cleanup(func() { files = was })
	files = newFileSweeper()
	first := newChat(t, l, "A")
	now := time.Now()
	if l.waitsOnWalk("A", now) {
		t.Error("no release asks for the walk, and the deletion waits for it")
	}
	files.wanting[first] = now.Add(-time.Minute)
	if !l.waitsOnWalk("A", now) {
		t.Error("the release asks for the walk, and the deletion does not wait for it")
	}
	files.wanting[first] = now.Add(-inventoryTimeout - time.Minute)
	if l.waitsOnWalk("A", now) {
		t.Error("the deletion waits for the walk past the list's bound")
	}
	files.wanting[first] = now.Add(-time.Minute)
	if err := writeNote(l.layout.clearing(first), accountNote{Since: now.Add(-inventoryTimeout - time.Minute), Reason: "test"}); err != nil {
		t.Fatal(err)
	}
	if l.waitsOnWalk("A", now) {
		t.Error("a number that has waited past the bound, and asked for the walk since, still holds the clean-up back")
	}
	if l.waitsOnWalk("nobody", now) {
		t.Error("a workspace with no number waits for the walk")
	}
}

// After a restart of the service no release has asked for the walk yet: the number's note says whether
// its deletion waits for a walk that was getting further.
func TestAfterARestartTheNoteSaysTheDeletionWaitsForTheWalk(t *testing.T) {
	l, _ := onAMacWithLaunchd(t)
	was := files
	t.Cleanup(func() { files = was })
	files = newFileSweeper()
	number := newChat(t, l, "A")
	now := time.Now()
	for _, c := range []struct {
		note accountNote
		want bool
	}{
		{accountNote{Since: now.Add(-time.Minute), Reason: "walking", Soon: true}, true},
		{accountNote{Since: now.Add(-time.Minute), Reason: "a mount"}, false},
		{accountNote{Since: now.Add(-inventoryTimeout - time.Minute), Reason: "walking", Soon: true}, false},
	} {
		files.wanting = map[int]time.Time{}
		if err := writeNote(l.layout.clearing(number), c.note); err != nil {
			t.Fatal(err)
		}
		if got := l.waitsOnWalk("A", now); got != c.want {
			t.Errorf("note %+v: waits on the walk %v, want %v", c.note, got, c.want)
		}
	}
	// A walk asked for past the bound is not held again by a newer note.
	files.wanting = map[int]time.Time{number: now.Add(-inventoryTimeout - time.Minute)}
	if err := writeNote(l.layout.clearing(number), accountNote{Since: now.Add(-time.Minute), Reason: "walking", Soon: true}); err != nil {
		t.Fatal(err)
	}
	if l.waitsOnWalk("A", now) {
		t.Error("a newer note holds the clean-up back again past the bound of a walk asked for before it")
	}
}
