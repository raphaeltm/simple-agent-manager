//go:build !(integration && darwin)

package machine

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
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
		{"more entries than SAM reads", func(w *launchdWorld, id int) { w.on[id] = launchdEnableLimit + 1 },
			func(w *launchdWorld, id int) { w.on[id] = 1 }, "more than the " + strconv.Itoa(launchdEnableLimit) + " SAM reads"},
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

// The control: what the user made outside launchd still retires the number, at once before a new chat
// and past the bound on release.
func TestALeftoverOutsideLaunchdStillRetires(t *testing.T) {
	mount := []mounted{{point: "/private/tmp/m", from: "/dev/disk5s1"}}
	t.Run("claim", func(t *testing.T) {
		l, w := onAMacWithLaunchd(t)
		first := newChat(t, l, "A")
		if err := endChat(t, l, "A"); err != nil {
			t.Fatal(err)
		}
		w.set(func() { w.mounts[firstUserID+first] = mount })
		if got := newChat(t, l, "B"); got == first || !l.layout.isRetired(first) {
			t.Errorf("a mount of the user: the next chat got %d, retired %v", got, l.layout.isRetired(first))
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

