package machine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestMain keeps the tests away from this computer's cron, at and launchd, and gives them a janitor
// that finds every user clear unless a test plants something.
func TestMain(m *testing.M) {
	root, err := os.MkdirTemp("", "sam-schedules-")
	if err != nil {
		panic(err)
	}
	scheduleRoot, launchdRecords = filepath.Join(root, "at"), filepath.Join(root, "launchd")
	for _, dir := range []string{filepath.Join(scheduleRoot, "tabs"), filepath.Join(scheduleRoot, "jobs"), filepath.Join(scheduleRoot, "spool"), launchdRecords} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			panic(err)
		}
	}
	janitor = &plantedJanitor{}
	code := m.Run()
	_ = os.RemoveAll(root)
	os.Exit(code)
}

// plantedJanitor remembers what a test left for a number's user, deletes it when asked, and says
// what is still there. A number in stuck keeps what was planted.
type plantedJanitor struct {
	mu      sync.Mutex
	planted map[int][]string
	stuck   map[int]bool
	cleared []int
}

func (j *plantedJanitor) plant(number int, what string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.planted == nil {
		j.planted = map[int][]string{}
	}
	j.planted[number] = append(j.planted[number], what)
}

func (j *plantedJanitor) clear(_ context.Context, number int) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.cleared = append(j.cleared, number)
	if !j.stuck[number] {
		delete(j.planted, number)
	}
	return nil
}

func (j *plantedJanitor) leftovers(_ context.Context, _ accountLauncher, number int) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if left := j.planted[number]; len(left) > 0 {
		return fmt.Errorf("%s is still there", left[0])
	}
	return nil
}

// withJanitor gives one test a janitor of its own.
func withJanitor(t *testing.T) *plantedJanitor {
	t.Helper()
	was := janitor
	j := &plantedJanitor{stuck: map[int]bool{}}
	janitor = j
	t.Cleanup(func() { janitor = was })
	return j
}

func chatsLayout(t *testing.T) (Layout, accountLauncher) {
	t.Helper()
	layout := Layout{Root: t.TempDir()}
	if err := errors.Join(os.MkdirAll(layout.Slots(), 0o755), os.MkdirAll(layout.Chats(), 0o755)); err != nil {
		t.Fatal(err)
	}
	return layout, accountLauncher{layout: layout}
}

// newChat gives a new chat its place, as SAM does before the chat starts.
func newChat(t *testing.T, a accountLauncher, id string) int {
	t.Helper()
	at, err := a.Prepare(a.layout.SlotDir(id))
	if err != nil {
		t.Fatal(err)
	}
	return at.UserID - firstUserID
}

func TestAJobLeftForANumberIsClearedBeforeTheNextChatGetsIt(t *testing.T) {
	j := withJanitor(t)
	layout, a := chatsLayout(t)
	first := newChat(t, a, "A")
	if err := os.Remove(layout.SlotDir("A")); err != nil { // the chat ended
		t.Fatal(err)
	}
	// Something of the last chat came back after it was cleared, as a job for cron would.
	j.plant(first, "a job for cron")
	if got := newChat(t, a, "B"); got != first {
		t.Errorf("the next chat got number %d, want %d once it was cleared", got, first)
	}
	if !slices.Contains(j.cleared, first) {
		t.Error("the number was not cleared before the next chat got it")
	}
	if layout.isRetired(first) {
		t.Error("a number that could be cleared was retired")
	}
}

func TestANumberThatCannotBeClearedGoesToNoOtherChat(t *testing.T) {
	j := withJanitor(t)
	layout, a := chatsLayout(t)
	first := newChat(t, a, "A")
	if err := os.Remove(layout.SlotDir("A")); err != nil {
		t.Fatal(err)
	}
	j.plant(first, "a process")
	j.stuck[first] = true
	second := newChat(t, a, "B")
	if second == first {
		t.Fatalf("a new chat got number %d, which still has %v", first, j.planted[first])
	}
	if !layout.isRetired(first) {
		t.Fatal("the number that could not be cleared was not retired")
	}
	note, ok := readNote(layout.retired(first))
	if !ok || !strings.Contains(note.Reason, "a process is still there") {
		t.Errorf("the note says %+v (%v), not why", note, ok)
	}
	if target, err := os.Readlink(layout.SlotDir("B")); err != nil || filepath.Base(target) != strconv.Itoa(second) {
		t.Errorf("the chat's link points at %q (%v)", target, err)
	}
	// Even once it is clear, the number stays out of use.
	j.stuck[first] = false
	delete(j.planted, first)
	if err := os.Remove(layout.SlotDir("B")); err != nil {
		t.Fatal(err)
	}
	if got := newChat(t, a, "C"); got == first {
		t.Errorf("a retired number went to a new chat")
	}
}

func TestAChatThatFindsNoClearNumberDoesNotStart(t *testing.T) {
	j := withJanitor(t)
	layout, a := chatsLayout(t)
	for number := range claimAttempts {
		j.plant(number, "a semaphore")
		j.stuck[number] = true
	}
	if at, err := a.Prepare(layout.SlotDir("A")); err == nil {
		t.Fatalf("the chat got user %d", at.UserID)
	}
	if _, err := os.Lstat(layout.SlotDir("A")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the chat kept a link: %v", err)
	}
	for number := range claimAttempts {
		if !layout.isRetired(number) {
			t.Errorf("number %d was not retired", number)
		}
	}
}

func TestAWakingChatKeepsItsNumberWithoutAClear(t *testing.T) {
	j := withJanitor(t)
	layout, a := chatsLayout(t)
	first := newChat(t, a, "A")
	j.cleared = nil
	// Its own files are its own: a chat that wakes is not cleared.
	j.plant(first, "the chat's own job")
	at, err := a.Prepare(layout.SlotDir("A"))
	if err != nil {
		t.Fatal(err)
	}
	if at.UserID != firstUserID+first || len(j.cleared) > 0 {
		t.Errorf("the waking chat has user %d and was cleared %v times", at.UserID, j.cleared)
	}
}

func TestTheUsersOfChatsMayNotAskCronOrAt(t *testing.T) {
	change := dscl
	t.Cleanup(func() { dscl = change })
	dscl = func(context.Context, ...string) error { return nil }
	cron, at := filepath.Join(scheduleRoot, "cron.deny"), filepath.Join(scheduleRoot, "at.deny")
	// What the owner listed stays, a last line without its newline included.
	if err := os.WriteFile(cron, []byte("daemon\nguest"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(at); err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(cron); _ = os.Remove(at) })
	a := accountLauncher{layout: Layout{Root: t.TempDir()}}
	for range 2 {
		for _, number := range []int{3, 12} {
			if err := a.createAccount(t.Context(), number, "/nowhere"); err != nil {
				t.Fatal(err)
			}
		}
	}
	for list, want := range map[string][]string{cron: {"daemon", "guest", "_samws3", "_samws12"}, at: {"_samws3", "_samws12"}} {
		lines, err := readLines(list)
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(lines, want) {
			t.Errorf("%s lists %q, want %q", list, lines, want)
		}
	}
	if err := allowSchedulesAgain(); err != nil {
		t.Fatal(err)
	}
	for list, want := range map[string]string{cron: "daemon\nguest\n", at: ""} {
		data, err := os.ReadFile(list)
		if err != nil || string(data) != want {
			t.Errorf("after SAM went, %s is %q (%v), want %q", list, data, err, want)
		}
	}
}

func TestJobsAndRecordsOfAUserAreFound(t *testing.T) {
	me, name := os.Getuid(), "_samws7"
	table := filepath.Join(scheduleRoot, "tabs", name)
	job := filepath.Join(scheduleRoot, "jobs", "a0000101a2b3c")
	output := filepath.Join(scheduleRoot, "spool", "out")
	turnedOff := filepath.Join(launchdRecords, "disabled."+strconv.Itoa(me)+".plist")
	items := filepath.Join(launchdRecords, "loginitems."+strconv.Itoa(me)+".plist")
	other := filepath.Join(scheduleRoot, "tabs", "_samws8")
	for _, path := range []string{table, job, output, turnedOff, items, other} {
		if err := os.WriteFile(path, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(path) })
	}
	found, err := scheduled(name, me)
	if err != nil {
		t.Fatal(err)
	}
	found = append(found, launchdLeft(me)...)
	slices.Sort(found)
	want := []string{table, job, output, turnedOff, items}
	slices.Sort(want)
	if !slices.Equal(found, want) {
		t.Errorf("found %q, want %q", found, want)
	}
	// Somebody else's waiting jobs are not the user's.
	if found, err := scheduled(name, me+1); err != nil || !slices.Equal(found, []string{table}) {
		t.Errorf("for another user, found %q (%v)", found, err)
	}
}

func TestSystemVObjectsOfAUserAreFound(t *testing.T) {
	// As ipcs -a prints them on macOS.
	listing := `IPC status from <running system> as of Tue Dec 29 10:30:00 UTC 2026
T     ID     KEY        MODE       OWNER    GROUP  CREATOR   CGROUP CBYTES  QNUM QBYTES LSPID LRPID   STIME    RTIME    CTIME
Message Queues:
q  65536 0x0000162e --rw-rw-rw-  _samws4  _samws4  _samws4  _samws4      0     0   2048     0     0 no-entry no-entry 10:01:02
Shared Memory:
T     ID     KEY        MODE       OWNER    GROUP  CREATOR   CGROUP NATTCH  SEGSZ  CPID  LPID   ATIME    DTIME    CTIME
m  65537 0x0000162f --rw-rw-rw-     owner    staff  _samws4  _samws4      0   4096  4321  4321 no-entry no-entry 10:01:03
m  65538 0x00001630 --rw-------     owner    staff    owner    staff      0   4096  4322  4322 no-entry no-entry 10:01:04
Semaphores:
T     ID     KEY        MODE       OWNER    GROUP  CREATOR   CGROUP NSEMS   OTIME    CTIME
s  65539 0x00001631 --ra-ra-ra-     5204     5204     5204     5204     1 no-entry 10:01:05
s  65540 0x00001632 --ra-ra-ra-  _samws40 _samws40 _samws40 _samws40     1 no-entry 10:01:06
`
	got := ipcOwnedBy(listing, 4)
	want := []ipcObject{{"q", "65536"}, {"m", "65537"}, {"s", "65539"}}
	if !slices.Equal(got, want) {
		t.Errorf("found %v, want %v", got, want)
	}
}

func TestARetriedReleaseThatEndsClearFreesTheNumber(t *testing.T) {
	j := withJanitor(t)
	l, _ := onAMac(t)
	if err := os.MkdirAll(l.layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	first := newChat(t, l, "A")
	j.plant(first, "a job for at")
	j.stuck[first] = true
	if err := l.Remove(t.Context(), "A"); err == nil {
		t.Fatal("a chat whose job is still there was removed")
	}
	note, pending := readNote(l.layout.clearing(first))
	if !pending || !strings.Contains(note.Reason, "a job for at is still there") || l.layout.isRetired(first) {
		t.Fatalf("after a failed release the note is %+v (%v), retired %v", note, pending, l.layout.isRetired(first))
	}
	if _, err := os.Lstat(l.layout.SlotDir("A")); err != nil {
		t.Errorf("the chat's link went before its account was clear: %v", err)
	}
	if got := newChat(t, l, "B"); got == first {
		t.Error("a new chat got the number of a chat that is not clear")
	}
	// SAM asks again, and this time the user ends clear.
	j.stuck[first] = false
	if err := l.Remove(t.Context(), "A"); err != nil {
		t.Fatal(err)
	}
	if exists(l.layout.clearing(first)) || l.layout.isRetired(first) {
		t.Error("a number whose user is clear is still noted")
	}
	if err := os.Remove(l.layout.SlotDir("A")); err != nil {
		t.Fatal(err)
	}
	if got := newChat(t, l, "C"); got != first {
		t.Errorf("a new chat got number %d, although %d is clear", got, first)
	}
}

func TestAReleaseThatStaysUnclearPastTheBoundRetiresTheNumber(t *testing.T) {
	j := withJanitor(t)
	l, _ := onAMac(t)
	if err := os.MkdirAll(l.layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	first := newChat(t, l, "A")
	j.plant(first, "a process")
	j.stuck[first] = true
	if err := l.Remove(t.Context(), "A"); err == nil {
		t.Fatal("a chat whose process is still there was removed")
	}
	// SAM asks again after a while, and the user is still not clear.
	if err := l.Remove(t.Context(), "A"); err == nil {
		t.Fatal("within the bound, the chat was removed")
	}
	note, _ := readNote(l.layout.clearing(first))
	note.Since = note.Since.Add(-clearRetireAfter)
	if err := writeNote(l.layout.clearing(first), note); err != nil {
		t.Fatal(err)
	}
	if err := l.Remove(t.Context(), "A"); err != nil {
		t.Fatalf("past the bound the chat may go, its number retired: %v", err)
	}
	if !l.layout.isRetired(first) || exists(l.layout.clearing(first)) {
		t.Fatal("the number was not retired")
	}
	var out strings.Builder
	printAccounts(&out, l.layout)
	if !strings.Contains(out.String(), "0 numbers wait to be cleared, 1 are retired") || !strings.Contains(out.String(), accountName(first)+"\tretired since ") || !strings.Contains(out.String(), "a process is still there") {
		t.Errorf("machine accounts says:\n%s", out.String())
	}
	if err := os.Remove(l.layout.SlotDir("A")); err != nil {
		t.Fatal(err)
	}
	j.stuck[first] = false
	if got := newChat(t, l, "B"); got == first {
		t.Error("a new chat got the retired number")
	}
}

func TestTheBoundForClearingHasADefaultAndLimits(t *testing.T) {
	for value, want := range map[string]time.Duration{
		"": time.Hour, "30m": 30 * time.Minute, "24h": 24 * time.Hour,
		"25h": time.Hour, "500ms": time.Hour, "-1m": time.Hour, "soon": time.Hour,
	} {
		if got := retireAfterSetting(value); got != want {
			t.Errorf("%q gives %v, want %v", value, got, want)
		}
	}
	if clearRetireAfter != time.Hour {
		t.Errorf("the service waits %v", clearRetireAfter)
	}
}

func TestARetiredNumberGetsNoEntriesWhenTheServiceStarts(t *testing.T) {
	l, r := onAMac(t)
	owners := processOwners
	t.Cleanup(func() { processOwners = owners })
	// A process of retired number 3 survived; chat 4 runs.
	processOwners = func(context.Context) (string, error) {
		return strconv.Itoa(firstUserID+3) + "\n" + strconv.Itoa(firstUserID+4) + "\n0\n", nil
	}
	if err := l.layout.retire(3, errors.New("a process is still there"), time.Now()); err != nil {
		t.Fatal(err)
	}
	// Its entry from before it was retired, as a service that ended halfway may have left it.
	r.lists.lists[l.layout.Chats()] = append(r.lists.lists[l.layout.Chats()], accountName(3))
	if err := l.closeChats(t.Context()); err != nil {
		t.Fatal(err)
	}
	r.socket(t)
	if err := l.openBroker(t.Context()); err != nil {
		t.Fatal(err)
	}
	r.want(t, "after the service started", []string{accountName(4)}, []string{accountName(4)})
}
