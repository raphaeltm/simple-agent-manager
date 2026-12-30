package machine

import (
	"cmp"
	"context"
	"errors"
	"fmt"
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

// TestMain keeps the unit tests off this computer (stubTheKernel); the live tests on a Mac keep it.
func TestMain(m *testing.M) {
	done := stubTheKernel()
	code := m.Run()
	done()
	os.Exit(code)
}

// plantedJanitor remembers what a test left for a number's user, deletes it when asked, and says
// what is still there. A number in stuck keeps what was planted; one in blind cannot be looked at.
type plantedJanitor struct {
	mu      sync.Mutex
	planted map[int][]string
	stuck   map[int]bool
	blind   map[int]bool
	failing map[int]error // a step of the clear fails, though the check then finds nothing
	cleared []int
	// withFiles is what each check was asked about the user's files in the shared places.
	withFiles []bool
}

func (j *plantedJanitor) plant(number int, what string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.planted == nil {
		j.planted = map[int][]string{}
	}
	j.planted[number] = append(j.planted[number], what)
}

func (j *plantedJanitor) clear(_ context.Context, _ accountLauncher, number int) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.cleared = append(j.cleared, number)
	if !j.stuck[number] {
		delete(j.planted, number)
	}
	return j.failing[number]
}

func (j *plantedJanitor) leftovers(_ context.Context, _ accountLauncher, number int, withFiles bool) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.withFiles = append(j.withFiles, withFiles)
	if j.blind[number] {
		return errors.New("the check timed out")
	}
	if left := j.planted[number]; len(left) > 0 {
		return leftover{fmt.Sprintf("%s is still there", left[0])}
	}
	return nil
}

// withJanitor gives one test a janitor and a walk for files of its own.
func withJanitor(t *testing.T) *plantedJanitor {
	t.Helper()
	was, wasFiles, wasVolume := janitor, files, inventoryRoot
	j := &plantedJanitor{stuck: map[int]bool{}, blind: map[int]bool{}, failing: map[int]error{}}
	janitor, files, inventoryRoot = j, newFileSweeper(), t.TempDir() // an empty volume
	t.Cleanup(func() { janitor, files, inventoryRoot = was, wasFiles, wasVolume })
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
	at, err := a.Prepare(t.Context(), a.layout.SlotDir(id))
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

// A step of the clear that fails keeps the number, although the check finds nothing: the check does not
// see all that a step does.
func TestAFailedStepKeepsTheNumberWhenAChatIsRemoved(t *testing.T) {
	j := withJanitor(t)
	layout, a := chatsLayout(t)
	first := newChat(t, a, "A")
	j.failing[first] = errors.New("ipcrm: not permitted")
	if err := a.Remove(t.Context(), "A"); err == nil || !strings.Contains(err.Error(), "ipcrm: not permitted") {
		t.Fatalf("the chat was removed although a step failed: %v", err)
	}
	if note, waiting := layout.waiting(first, time.Now()); !waiting || note.State != stateCouldNotLook {
		t.Errorf("the number does not wait: %+v %v", note, waiting)
	}
	if got := newChat(t, a, "B"); got == first {
		t.Error("the next chat got the number of a clear that failed")
	}
}

func TestAFailedStepKeepsTheNumberFromANewChat(t *testing.T) {
	j := withJanitor(t)
	layout, a := chatsLayout(t)
	first := newChat(t, a, "A")
	if err := os.Remove(layout.SlotDir("A")); err != nil { // the chat ended
		t.Fatal(err)
	}
	j.failing[first] = errors.New("ipcrm: not permitted")
	if got := newChat(t, a, "B"); got == first {
		t.Error("the next chat got the number of a clear that failed")
	}
	if !slices.Contains(j.cleared, first) {
		t.Error("the number was not tried")
	}
	if _, waiting := layout.waiting(first, time.Now()); !waiting {
		t.Error("the number does not wait for its next try")
	}
	if layout.isRetired(first) {
		t.Error("a failed step retired the number")
	}
}

// A number retired while its chat slept does not hold the chat when it is deleted later.
func TestAChatOnARetiredNumberIsRemovedAtOnce(t *testing.T) {
	j := withJanitor(t)
	layout, a := chatsLayout(t)
	first := newChat(t, a, "A")
	j.stuck[first] = true
	j.plant(first, "a job for cron")
	if err := layout.retire(first, errors.New("found while the chat slept"), time.Now()); err != nil {
		t.Fatal(err)
	}
	j.cleared = nil
	if err := a.Remove(t.Context(), "A"); err != nil {
		t.Fatalf("a chat on a retired number is held: %v", err)
	}
	// The release ran in full before the chat went: its processes were ended and its jobs, records and
	// files cleared (janitor.clear); the slot manager deletes the chat's folder once Remove returns.
	if !slices.Equal(j.cleared, []int{first}) {
		t.Errorf("the account was cleared %v times before the chat went", j.cleared)
	}
	if exists(layout.clearing(first)) {
		t.Error("a retired number has a waiting note")
	}
	if !layout.isRetired(first) {
		t.Error("the number is no longer retired")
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
	// As after a release, the number waits, and is retired only once it is still not clear past the
	// bound from when it was first found.
	note, ok := readNote(layout.clearing(first))
	if layout.isRetired(first) || !ok || note.State != stateFound || !strings.Contains(note.Reason, "a process is still there") {
		t.Fatalf("the number is %+v (%v), retired %v, want waiting with why", note, ok, layout.isRetired(first))
	}
	if err := os.Remove(layout.SlotDir("B")); err != nil {
		t.Fatal(err)
	}
	timePasses(t, layout, first, clearRetireAfter)
	if got := newChat(t, a, "B"); got == first || !layout.isRetired(first) {
		t.Fatalf("past the bound the chat got %d, retired %v", got, layout.isRetired(first))
	}
	second, _ = a.number(layout.SlotDir("B"))
	note, ok = readNote(layout.retired(first))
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
	if newChat(t, a, "C") == first {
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
	if at, err := a.Prepare(t.Context(), layout.SlotDir("A")); err == nil {
		t.Fatalf("the chat got user %d", at.UserID)
	}
	if _, err := os.Lstat(layout.SlotDir("A")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the chat kept a link: %v", err)
	}
	for number := range claimAttempts {
		if _, waiting := layout.waiting(number, time.Now()); layout.isRetired(number) || !waiting {
			t.Errorf("number %d: retired %v, waiting %v; want waiting", number, layout.isRetired(number), waiting)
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
	at, err := a.Prepare(t.Context(), layout.SlotDir("A"))
	if err != nil {
		t.Fatal(err)
	}
	if at.UserID != firstUserID+first || len(j.cleared) > 0 {
		t.Errorf("the waking chat has user %d and was cleared %v times", at.UserID, j.cleared)
	}
}

// plantingRoots gives one test its own folders for cron and at, launchd's records and mail. The live
// build (integration, darwin) keeps the Mac's own, so a test that plants files there must not use them.
func plantingRoots(t *testing.T) {
	t.Helper()
	wasSchedule, wasRecords, wasMail := scheduleRoot, launchdRecords, mailRoot
	t.Cleanup(func() { scheduleRoot, launchdRecords, mailRoot = wasSchedule, wasRecords, wasMail })
	root := t.TempDir()
	scheduleRoot, launchdRecords, mailRoot = filepath.Join(root, "at"), filepath.Join(root, "launchd"), filepath.Join(root, "mail")
	for _, dir := range []string{filepath.Join(scheduleRoot, "tabs"), filepath.Join(scheduleRoot, "jobs"), filepath.Join(scheduleRoot, "spool"), launchdRecords, mailRoot} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
}

func TestJobsAndRecordsOfAUserAreFound(t *testing.T) {
	plantingRoots(t)
	me, name := os.Getuid(), "_samws7"
	table := filepath.Join(scheduleRoot, "tabs", name)
	job := filepath.Join(scheduleRoot, "jobs", "a0000101a2b3c4")
	output := filepath.Join(scheduleRoot, "spool", "out")
	items := filepath.Join(launchdRecords, "loginitems."+strconv.Itoa(me)+".plist")
	mail := filepath.Join(mailRoot, name)
	other := filepath.Join(scheduleRoot, "tabs", "_samws8")
	for _, path := range []string{table, job, output, items, mail, other} {
		if err := os.WriteFile(path, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(path) })
	}
	found, err := scheduled(name, me)
	if err != nil {
		t.Fatal(err)
	}
	left, err := launchdLeft(me)
	if err != nil {
		t.Fatal(err)
	}
	found = append(found, left...)
	slices.Sort(found)
	want := []string{table, job, output, items} // any user can send mail, so the check does not count it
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
m  65541 0x00001633 --rw-------  _samws4    staff  _samws9    staff      0   4096  4323  4323 no-entry no-entry 10:01:07
Semaphores:
T     ID     KEY        MODE       OWNER    GROUP  CREATOR   CGROUP NSEMS   OTIME    CTIME
s  65539 0x00001631 --ra-ra-ra-     5204     5204     5204     5204     1 no-entry 10:01:05
s  65540 0x00001632 --ra-ra-ra-  _samws40 _samws40 _samws40 _samws40     1 no-entry 10:01:06
`
	made, given := ipcObjects(listing, 4)
	if want := []ipcObject{{"q", "65536"}, {"m", "65537"}, {"s", "65539"}}; !slices.Equal(made, want) {
		t.Errorf("found %v made by the user, want %v", made, want)
	}
	// Another chat made this one and gave it to the user: it is deleted with the user's, and it does
	// not count against the number.
	if want := []ipcObject{{"m", "65541"}}; !slices.Equal(given, want) {
		t.Errorf("found %v given to the user, want %v", given, want)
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
	if newChat(t, l, "B") == first {
		t.Error("a new chat got the number of a chat that is not clear")
	}
	// SAM asks again, and this time the user ends clear.
	j.stuck[first] = false
	timePasses(t, l.layout, first, clearRetryMax)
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
	timePasses(t, l.layout, first, clearRetryMax)
	if err := l.Remove(t.Context(), "A"); err == nil {
		t.Fatal("within the bound, the chat was removed")
	}
	timePasses(t, l.layout, first, clearRetireAfter)
	if err := l.Remove(t.Context(), "A"); err != nil {
		t.Fatalf("past the bound the chat may go, its number retired: %v", err)
	}
	if !l.layout.isRetired(first) || exists(l.layout.clearing(first)) {
		t.Fatal("the number was not retired")
	}
	var out strings.Builder
	if err := printAccounts(&out, l.layout); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "0 numbers wait to be cleared (0 found something, 0 could not look), 1 are retired") || !strings.Contains(out.String(), accountName(first)+"\tretired since ") || !strings.Contains(out.String(), "a process is still there") {
		t.Errorf("machine accounts says:\n%s", out.String())
	}
	if err := os.Remove(l.layout.SlotDir("A")); err != nil {
		t.Fatal(err)
	}
	j.stuck[first] = false
	if newChat(t, l, "B") == first {
		t.Error("a new chat got the retired number")
	}
}

func TestTheBoundForClearingHasADefaultAndLimits(t *testing.T) {
	for value, want := range map[string]time.Duration{
		"": time.Hour, "30m": 30 * time.Minute, "24h": 24 * time.Hour,
		"25h": time.Hour, "500ms": time.Hour, "-1m": time.Hour, "soon": time.Hour,
	} {
		if got := durationSetting(clearRetireAfterEnv, value, defaultClearRetireAfter, time.Second); got != want {
			t.Errorf("%q gives %v, want %v", value, got, want)
		}
	}
	if clearRetireAfter != time.Hour {
		t.Errorf("the service waits %v", clearRetireAfter)
	}
}

func TestARetiredNumberGetsNoEntriesWhenTheServiceStarts(t *testing.T) {
	l, r := onAMac(t)
	owners := processUsers
	t.Cleanup(func() { processUsers = owners })
	// A process of retired number 3 survived; chat 4 runs.
	processUsers = func() ([]int, error) { return []int{firstUserID + 3, firstUserID + 4, 0}, nil }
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

func TestACheckThatCannotLookRetiresNothing(t *testing.T) {
	j := withJanitor(t)
	layout, a := chatsLayout(t)
	// Before a new chat: number 0 cannot be checked, so it waits, and the chat gets the next number.
	j.blind[0] = true
	if got := newChat(t, a, "A"); got != 1 {
		t.Errorf("the chat got number %d, want 1", got)
	}
	note, waiting := layout.waiting(0, time.Now())
	if layout.isRetired(0) || exists(layout.checking(0)) || !waiting || note.State != stateCouldNotLook || note.Attempts != 1 {
		t.Errorf("a check that could not look retired the number, or left it %+v (waiting %v)", note, waiting)
	}
	// Until its next try is due, no chat tries it.
	j.blind[0] = false
	if got := newChat(t, a, "B"); got != 2 {
		t.Errorf("a number that waits was tried again at once: the chat got %d, want 2", got)
	}
	// Once the try is due and the check can look, the number goes back into use.
	timePasses(t, layout, 0, clearRetryMax)
	if got := newChat(t, a, "C"); got != 0 {
		t.Errorf("once the check could look, the chat got number %d, want 0", got)
	}
	if exists(layout.clearing(0)) {
		t.Error("a number in use again is still noted as waiting")
	}
}

func TestAReleaseThatCannotLookPastTheBoundWaits(t *testing.T) {
	j := withJanitor(t)
	l, _ := onAMac(t)
	if err := os.MkdirAll(l.layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	first := newChat(t, l, "A")
	j.blind[first] = true
	if err := l.Remove(t.Context(), "A"); err == nil {
		t.Fatal("a chat whose check could not look was removed")
	}
	timePasses(t, l.layout, first, 2*clearRetireAfter)
	if err := l.Remove(t.Context(), "A"); err == nil || l.layout.isRetired(first) {
		t.Fatalf("past the bound a check that could not look retired the number (%v)", err)
	}
	if !exists(l.layout.clearing(first)) {
		t.Error("the number is no longer noted as waiting")
	}
	j.blind[first] = false
	timePasses(t, l.layout, first, clearRetryMax)
	if err := l.Remove(t.Context(), "A"); err != nil || exists(l.layout.clearing(first)) {
		t.Errorf("once the check could look, the release ended with %v", err)
	}
}

func TestAServiceThatStoppedDuringTheCheckChecksAgain(t *testing.T) {
	j := withJanitor(t)
	layout, a := chatsLayout(t)
	// The service claimed number 0 for chat A, which wrote that it checks it, and stopped.
	if _, _, err := a.claim(layout.SlotDir("A"), nil, true); err != nil {
		t.Fatal(err)
	}
	if !exists(layout.checking(0)) {
		t.Fatal("claim did not note that the number is being checked")
	}
	j.plant(0, "a job for cron")
	j.stuck[0] = true
	got := newChat(t, a, "A")
	if _, waiting := layout.waiting(0, time.Now()); got == 0 || !waiting {
		t.Errorf("the chat got number %d; 0 waiting %v", got, waiting)
	}
	// Once its check passed, the chat wakes without another.
	j.cleared = nil
	if again := newChat(t, a, "A"); again != got || len(j.cleared) > 0 {
		t.Errorf("the chat woke on number %d after %v clears", again, j.cleared)
	}
	if exists(layout.checking(got)) {
		t.Error("the note of the check stayed")
	}
}

func TestANumberWhoseNoteCannotBeWrittenStaysTaken(t *testing.T) {
	j := withJanitor(t)
	layout, a := chatsLayout(t)
	j.plant(0, "a process")
	j.stuck[0] = true
	if os.Geteuid() == 0 {
		t.Skip("root writes into any folder")
	}
	// No note can be written where waiting numbers go.
	clearing := filepath.Dir(layout.clearing(0))
	if err := errors.Join(os.MkdirAll(layout.State(), 0o700), os.Mkdir(clearing, 0o500)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(clearing, 0o700) })
	if _, err := a.Prepare(t.Context(), layout.SlotDir("A")); err == nil {
		t.Fatal("the chat started")
	}
	if target, err := os.Readlink(layout.SlotDir("A")); err != nil || filepath.Base(target) != "0" {
		t.Errorf("the number that could be neither cleared nor noted is not held: %q %v", target, err)
	}
	// The next start of the chat checks the number again instead of taking it unchecked.
	j.cleared = nil
	if number, err := a.Prepare(t.Context(), layout.SlotDir("A")); err == nil || len(j.cleared) == 0 {
		t.Errorf("the next start got %v (%v) after %d clears", number, err, len(j.cleared))
	}
}

func TestARecheckThatCannotNoteKeepsTheNumberAndSaysWhy(t *testing.T) {
	j := withJanitor(t)
	layout, a := chatsLayout(t)
	if os.Geteuid() == 0 {
		t.Skip("root writes into any folder")
	}
	// The service stopped while it checked number 0 for chat A; on the recheck the number has a
	// leftover, and no note can be written where waiting numbers go.
	if _, _, err := a.claim(layout.SlotDir("A"), nil, true); err != nil {
		t.Fatal(err)
	}
	j.plant(0, "a process")
	j.stuck[0] = true
	clearing := filepath.Dir(layout.clearing(0))
	if err := os.Mkdir(clearing, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(clearing, 0o700) })
	_, err := a.Prepare(t.Context(), layout.SlotDir("A"))
	if err == nil || !strings.Contains(err.Error(), "a process is still there") || strings.Contains(err.Error(), "file exists") {
		t.Errorf("the start says %v", err)
	}
	if target, err := os.Readlink(layout.SlotDir("A")); err != nil || filepath.Base(target) != "0" {
		t.Errorf("the number that could not be noted is not held: %q %v", target, err)
	}
	j.cleared = nil
	if number, err := a.Prepare(t.Context(), layout.SlotDir("A")); err == nil || len(j.cleared) == 0 {
		t.Errorf("the next start got %v (%v) after %d clears", number, err, len(j.cleared))
	}
}

func TestASleepingChatOnARetiredNumberKeepsItsEntries(t *testing.T) {
	l, r := onAMac(t)
	owners := processUsers
	t.Cleanup(func() { processUsers = owners })
	processUsers = func() ([]int, error) { return []int{firstUserID + 3}, nil }
	// Its release ran out of time while it slept; it kept its link, and woke.
	if err := errors.Join(os.MkdirAll(l.layout.Slots(), 0o755), os.MkdirAll(filepath.Join(l.layout.Chats(), "3"), 0o700)); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(l.layout.Chats(), "3"), l.layout.SlotDir("S")); err != nil {
		t.Fatal(err)
	}
	if err := l.layout.retire(3, leftover{"a process is still there"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := l.closeChats(t.Context()); err != nil {
		t.Fatal(err)
	}
	r.socket(t)
	if err := l.openBroker(t.Context()); err != nil {
		t.Fatal(err)
	}
	r.want(t, "after the service started", []string{accountName(3)}, []string{accountName(3)})
}

func TestFindTellsALeftoverFromACheckThatCouldNotLook(t *testing.T) {
	exitOne := exec.Command("/bin/sh", "-c", "exit 1").Run()
	killed := exec.Command("/bin/sh", "-c", "kill -9 $$").Run()
	for _, c := range []struct {
		name, out, complaints string
		err                   error
		found, blind          bool
	}{
		{name: "nothing", err: nil},
		{name: "a file", out: "/private/tmp/x\n", err: nil, found: true},
		{name: "a file and complaints", out: "/private/tmp/x\n", complaints: "find: /private/var/db/x: Operation not permitted\n", err: exitOne, found: true},
		{name: "only folders macOS keeps shut", complaints: "find: /private/var/db/ConfigurationProfiles/Store: Operation not permitted\n", err: exitOne},
		{name: "a file that went while find walked", complaints: "find: /private/tmp/a: No such file or directory\n", err: exitOne},
		{name: "another complaint", complaints: "find: fts_read: Input/output error\n", err: exitOne, blind: true},
		{name: "killed", err: killed, blind: true},
		{name: "timed out", err: context.DeadlineExceeded, blind: true},
	} {
		err := foundShared(c.out, c.complaints, c.err)
		// Another chat could have given the file a second name there: found, but it retires nothing.
		if isFound(err) != c.found || isLeftover(err) || (err != nil && !c.found) != c.blind {
			t.Errorf("%s: %v (found %v, leftover %v)", c.name, err, isFound(err), isLeftover(err))
		}
	}
}

func TestAMountIsUnmountedByItsDeviceWhateverItsName(t *testing.T) {
	// A chat names its mount points. Root must never pass such a name to a tool, where a line break, a
	// leading dash or a space could become another argument or an option.
	hostile := []string{"/private/tmp/a\nz on -A (q, mounted by _samws7)\nb", "-A", "/private/tmp/a b/-f", "--", "/private/tmp/x\x00y"}
	var mounts []mounted
	for i, point := range hostile {
		mounts = append(mounts, mounted{point: point, from: fmt.Sprintf("/dev/disk%ds1", 5+i)})
	}
	mounts = append(mounts,
		mounted{point: "/private/tmp/share", from: "//guest@-A/share"},
		mounted{point: "/private/tmp/odd", from: "/dev/disk5s1\n-A"},
		mounted{point: "/private/tmp/dash", from: "-A"},
	)
	var ran [][]string
	wasList, wasRun := listMounts, hostRun
	t.Cleanup(func() { listMounts, hostRun = wasList, wasRun })
	listMounts = func(uid int) ([]mounted, error) {
		if uid != firstUserID+4 {
			t.Errorf("listed the mounts of %d", uid)
		}
		return mounts, nil
	}
	hostRun = func(_ context.Context, name string, args ...string) error {
		ran = append(ran, append([]string{name}, args...))
		return nil
	}
	err := unmount(t.Context(), firstUserID+4)
	var want [][]string
	for i := range hostile {
		want = append(want, []string{"/usr/sbin/diskutil", "unmount", "force", fmt.Sprintf("/dev/disk%ds1", 5+i)})
	}
	if !slices.EqualFunc(ran, want, slices.Equal) {
		t.Errorf("ran %q, want %q", ran, want)
	}
	// The three mounts that are not from a disk are left, and say so: the check then finds them.
	if err == nil || strings.Count(err.Error(), "is left") != 3 {
		t.Errorf("unmount says %v", err)
	}
}

func TestAMountWithAHostileNameIsFoundForItsUserOnly(t *testing.T) {
	none := exec.Command("/bin/sh", "-c", "exit 1").Run()
	l, _ := onAMac(t)
	check := onTheCheck{pgrepErr: none, mounts: map[int][]mounted{firstUserID + 3: {{point: "a\nz on -A (q, mounted by _samws7)\nb", from: "/dev/disk5s1"}}}}
	check.use(t)
	if err := (macJanitor{}).leftovers(t.Context(), l, 7, true); err != nil {
		t.Errorf("number 7 is held by the mount of number 3: %v", err)
	}
	err := macJanitor{}.leftovers(t.Context(), l, 3, true)
	if !isLeftover(err) || !strings.Contains(err.Error(), `"a\nz on -A`) {
		t.Errorf("the mount of number 3 is not found as it is: %v", err)
	}
}

func TestTheCheckLooksRightInsideTheSharedFolders(t *testing.T) {
	// A file such as /private/tmp/x is the first place a chat would leave one.
	args := sharedLeftArgs("5204")
	if i := slices.Index(args, "-mindepth"); i < 0 || args[i+1] != "1" {
		t.Errorf("find runs with %q", args)
	}
}

// onTheCheck gives the real check fake answers from the Mac's tools.
type onTheCheck struct {
	processes, ipcs, files string
	// turnedOff is what launchctl print-disabled prints; none turned off when empty.
	turnedOff string
	mounts    map[int][]mounted // by user id
	pgrepErr  error
}

func (c *onTheCheck) use(t *testing.T) {
	t.Helper()
	was, wasFind, wasList := hostOutput, findShared, listMounts
	t.Cleanup(func() { hostOutput, findShared, listMounts = was, wasFind, wasList })
	listMounts = func(uid int) ([]mounted, error) { return c.mounts[uid], nil }
	hostOutput = func(_ context.Context, name string, _ ...string) (string, error) {
		switch name {
		case "/usr/bin/pgrep":
			return c.processes, c.pgrepErr
		case "/usr/bin/ipcs":
			return c.ipcs, nil
		case "/bin/launchctl":
			return cmp.Or(c.turnedOff, noneTurnedOff), nil
		}
		return "", fmt.Errorf("unexpected %s", name)
	}
	findShared = func(context.Context, []string) (string, string, error) { return c.files, "", nil }
}

func TestTheCheckFindsWhatAUserLeft(t *testing.T) {
	plantingRoots(t)
	none := exec.Command("/bin/sh", "-c", "exit 1").Run() // pgrep: no process
	broken := exec.Command("/bin/sh", "-c", "exit 3").Run()
	ipcsHeader := "IPC status from <running system>\nT     ID     KEY        MODE       OWNER    GROUP  CREATOR   CGROUP\nSemaphores:\n"
	for _, c := range []struct {
		name    string
		check   onTheCheck
		entry   bool
		mail    bool
		plant   string // under scheduleRoot, or launchdRecords for a .plist
		found   bool
		planted bool
		held    bool // by launchd: kept back, never retired
		blind   bool
		// closed: launchd's records cannot be looked at, so the check could not look; that retires nothing.
		closed bool
	}{
		{name: "clear", check: onTheCheck{pgrepErr: none}},
		{name: "a process", check: onTheCheck{processes: "4242", pgrepErr: nil}, found: true},
		{name: "pgrep broke", check: onTheCheck{pgrepErr: broken}, blind: true},
		{name: "a semaphore it made", check: onTheCheck{pgrepErr: none, ipcs: ipcsHeader + "s  65539 0x1 --ra-------  owner staff _samws2 staff 1 no-entry 10:01:05\n"}, found: true},
		{name: "a semaphore another chat gave it", check: onTheCheck{pgrepErr: none, ipcs: ipcsHeader + "s  65539 0x1 --ra-------  _samws2 staff _samws5 staff 1 no-entry 10:01:05\n"}},
		{name: "a disk image it mounted", check: onTheCheck{pgrepErr: none, mounts: map[int][]mounted{firstUserID + 2: {{point: "/private/tmp/m", from: "/dev/disk5s1"}}}}, found: true},
		{name: "a disk image another user mounted", check: onTheCheck{pgrepErr: none, mounts: map[int][]mounted{firstUserID + 5: {{point: "/private/tmp/m", from: "/dev/disk5s1"}}}}},
		// SAM gives the entries and takes them away: one left is SAM's failure, which retires nothing.
		{name: "an entry on SAM's folder", check: onTheCheck{pgrepErr: none}, entry: true, blind: true},
		{name: "a file in a shared folder", check: onTheCheck{pgrepErr: none, files: "/private/tmp/x\n"}, planted: true},
		{name: "mail another chat sent it", check: onTheCheck{pgrepErr: none}, mail: true},
		{name: "a table for cron", check: onTheCheck{pgrepErr: none}, plant: filepath.Join("tabs", accountName(2)), found: true},
		{name: "a login item in launchd's record", check: onTheCheck{pgrepErr: none}, plant: "loginitems." + strconv.Itoa(firstUserID+2) + ".plist", found: true},
		{name: "launchd's record of login items cannot be looked at", check: onTheCheck{pgrepErr: none}, closed: true, blind: true},
		{name: "a table for cron while launchd's record cannot be looked at", check: onTheCheck{pgrepErr: none}, plant: filepath.Join("tabs", accountName(2)), closed: true, found: true},
		{name: "a job it turned off in launchd", check: onTheCheck{pgrepErr: none, turnedOff: turnedOffList("com.example.a", "enabled", "com.example.b", "disabled")}, held: true},
		{name: "jobs it turned off and turned on again", check: onTheCheck{pgrepErr: none, turnedOff: turnedOffList("com.example.a", "enabled", "com.example.b", "enabled")}},
		{name: "launchd's record of jobs turned off kept, with none turned off", check: onTheCheck{pgrepErr: none}, plant: "disabled." + strconv.Itoa(firstUserID+2) + ".plist"},
		{name: "a line of launchd's list SAM cannot read", check: onTheCheck{pgrepErr: none, turnedOff: turnedOffList("com.example.a", "enabled") + "\t\t\"b\" => maybe\n"}, held: true},
		{name: "a label over two lines", check: onTheCheck{pgrepErr: none, turnedOff: "\n\tdisabled services = {\n\t\t\"a\n\" => disabled\n\t}\n"}, held: true},
		{name: "more jobs turned off than SAM turns on again", check: onTheCheck{pgrepErr: none, turnedOff: manyTurnedOff(launchdEnableLimit + 1)}, held: true},
	} {
		t.Run(c.name, func(t *testing.T) {
			l, r := onAMac(t)
			c.check.use(t)
			if c.check.turnedOff != "" { // launchd keeps a record of a user who turned jobs off
				record := filepath.Join(launchdRecords, "disabled."+strconv.Itoa(firstUserID+2)+".plist")
				if err := os.WriteFile(record, nil, 0o600); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Remove(record) })
			}
			if c.entry {
				r.lists.lists[l.layout.Chats()] = append(r.lists.lists[l.layout.Chats()], accountName(2))
			}
			if c.mail {
				box := filepath.Join(mailRoot, accountName(2))
				if err := os.WriteFile(box, []byte("From x\n"), 0o600); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Remove(box) })
			}
			if c.plant != "" {
				path := filepath.Join(scheduleRoot, c.plant)
				if strings.HasSuffix(c.plant, ".plist") {
					path = filepath.Join(launchdRecords, c.plant)
				}
				if err := os.WriteFile(path, nil, 0o600); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Remove(path) })
			}
			if c.closed {
				if os.Geteuid() == 0 {
					t.Skip("root can look into a folder it closed")
				}
				if err := os.Chmod(launchdRecords, 0); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Chmod(launchdRecords, 0o755) })
			}
			err := macJanitor{}.leftovers(t.Context(), l, 2, true)
			if isLeftover(err) != c.found || isFound(err) != (c.found || c.planted || c.held) || onlyHeldByLaunchd(err) != c.held || (err != nil && !c.found && !c.planted && !c.held) != c.blind {
				t.Errorf("the check says %v (leftover %v, found %v, held by launchd %v)", err, isLeftover(err), isFound(err), onlyHeldByLaunchd(err))
			}
		})
	}
}

// noneTurnedOff is what launchctl print-disabled prints for a user who turned off no job, byte for byte
// as macOS 27.3 prints it (before hostOutput takes the white space around it away).
const noneTurnedOff = "\n\tdisabled services = (no disabled services)\n"

// turnedOffList is what launchctl print-disabled prints for the jobs given, each with its state.
func turnedOffList(labelsAndStates ...string) string {
	var out strings.Builder
	out.WriteString("\n\tdisabled services = {\n")
	for i := 0; i+1 < len(labelsAndStates); i += 2 {
		fmt.Fprintf(&out, "\t\t%q => %s\n", labelsAndStates[i], labelsAndStates[i+1])
	}
	out.WriteString("\t}\n")
	return out.String()
}

func manyTurnedOff(n int) string {
	jobs := make([]string, 0, 2*n)
	for i := range n {
		jobs = append(jobs, "com.example.job"+strconv.Itoa(i), "disabled")
	}
	return turnedOffList(jobs...)
}

// timePasses moves the waiting note of a number back by d, as if that much time had passed.
func timePasses(t *testing.T, l Layout, number int, d time.Duration) {
	t.Helper()
	note, ok := readNote(l.clearing(number))
	if !ok {
		t.Fatalf("number %d has no waiting note", number)
	}
	note.Since, note.LastTry = note.Since.Add(-d), note.LastTry.Add(-d)
	if !note.LeftSince.IsZero() {
		note.LeftSince = note.LeftSince.Add(-d)
	}
	if err := writeNote(l.clearing(number), note); err != nil {
		t.Fatal(err)
	}
}

func TestRetriesOfANumberAreSpaced(t *testing.T) {
	for attempts, want := range map[int]time.Duration{
		1: time.Minute, 2: 2 * time.Minute, 3: 4 * time.Minute, 4: 8 * time.Minute,
		5: 16 * time.Minute, 6: 30 * time.Minute, 50: 30 * time.Minute,
	} {
		if got := retryAfter(attempts); got != want {
			t.Errorf("after %d tries a number waits %v, want %v", attempts, got, want)
		}
	}
	j := withJanitor(t)
	l, _ := onAMac(t)
	if err := os.MkdirAll(l.layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	first := newChat(t, l, "A")
	j.blind[first] = true
	if err := l.Remove(t.Context(), "A"); err == nil {
		t.Fatal("a chat whose check could not look was removed")
	}
	// SAM asks every few seconds: until the next try is due, nothing runs.
	tries := len(j.cleared)
	for range 5 {
		if err := l.Remove(t.Context(), "A"); err == nil || !strings.Contains(err.Error(), "tried again at") {
			t.Fatalf("a release before its next try says %v", err)
		}
	}
	if len(j.cleared) != tries {
		t.Errorf("the clear ran %d times before its next try was due", len(j.cleared)-tries)
	}
	timePasses(t, l.layout, first, retryAfter(1))
	if err := l.Remove(t.Context(), "A"); err == nil || len(j.cleared) != tries+1 {
		t.Errorf("once due, the clear ran %d times (%v)", len(j.cleared)-tries, err)
	}
	if note, _ := readNote(l.layout.clearing(first)); note.Attempts != 2 || note.State != stateCouldNotLook {
		t.Errorf("after two tries the note is %+v", note)
	}
}

func TestAFullMacRefusesANewChatAtOnce(t *testing.T) {
	withJanitor(t)
	layout, a := chatsLayout(t)
	running := []int{newChat(t, a, "A"), newChat(t, a, "B")}
	now := time.Now()
	if err := writeNote(layout.clearing(2), accountNote{Since: now, Reason: "the check timed out", State: stateCouldNotLook, Attempts: 1, LastTry: now}); err != nil {
		t.Fatal(err)
	}
	for number := 3; number < accountLimit; number++ {
		if err := writeNote(layout.retired(number), accountNote{Since: now, Reason: "a process is still there"}); err != nil {
			t.Fatal(err)
		}
	}
	started := time.Now()
	_, err := a.Prepare(t.Context(), layout.SlotDir("C"))
	if err == nil {
		t.Fatal("a new chat started on a full Mac")
	}
	if took := time.Since(started); took > 5*time.Second {
		t.Errorf("the refusal took %v", took)
	}
	want := fmt.Sprintf("no room for another workspace: 2 of its %d accounts belong to workspaces, 1 wait to be cleared and %d are retired", accountLimit, accountLimit-3)
	if !strings.Contains(err.Error(), want) {
		t.Errorf("the refusal says %q", err)
	}
	for i, id := range []string{"A", "B"} {
		if number, err := a.number(layout.SlotDir(id)); err != nil || number != running[i] {
			t.Errorf("chat %s lost its number: %d (%v)", id, number, err)
		}
	}
	if exists(layout.SlotDir("C")) {
		t.Error("the refused chat kept a link")
	}
}

func TestMachineAccountsTellsTheThreeStatesApart(t *testing.T) {
	layout, _ := chatsLayout(t)
	at := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
	for number, note := range map[int]accountNote{
		4: {Since: at, Reason: "a job for at is still there", State: stateFound, Attempts: 2, LastTry: at.Add(time.Minute)},
		5: {Since: at, Reason: "the check timed out", State: stateCouldNotLook, Attempts: 3, LastTry: at.Add(3 * time.Minute)},
	} {
		if err := writeNote(layout.clearing(number), note); err != nil {
			t.Fatal(err)
		}
	}
	if err := layout.retire(6, leftover{"a process is still there"}, at); err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	if err := printAccounts(&out, layout); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"2 numbers wait to be cleared (1 found something, 1 could not look), 1 are retired",
		"_samws4\twaiting, found, since 2026-12-29T12:00:00Z, 2 tries, last 2026-12-29T12:01:00Z, next 2026-12-29T12:03:00Z\t\"a job for at is still there\"",
		"_samws5\twaiting, could not look, since 2026-12-29T12:00:00Z, 3 tries, last 2026-12-29T12:03:00Z, next 2026-12-29T12:07:00Z\t\"the check timed out\"",
		"_samws6\tretired since 2026-12-29T12:00:00Z\t\"a process is still there\"",
	} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("machine accounts lacks %q:\n%s", want, out.String())
		}
	}
}

// An entry on SAM's folder for a number no chat has goes before the next chat gets the number: on the
// Mac, entries an earlier service kept, while launchd ran a process of each user, retired three numbers.
func TestTheClearBeforeANewChatTakesAwayAnEntryLeftOnSamsFolder(t *testing.T) {
	none := exec.Command("/bin/sh", "-c", "exit 1").Run() // pgrep: no process
	l, r := onAMac(t)
	check := onTheCheck{pgrepErr: none}
	check.use(t)
	was := janitor
	t.Cleanup(func() { janitor = was })
	janitor = macJanitor{}
	r.lists.lists[l.layout.Chats()] = append(r.lists.lists[l.layout.Chats()], accountName(2), accountName(3))
	if err := l.clearForNew(t.Context(), 2); err != nil {
		t.Fatalf("the clear before a new chat says %v", err)
	}
	if users := r.lists.lists[l.layout.Chats()]; slices.Contains(users, accountName(2)) || !slices.Contains(users, accountName(3)) {
		t.Errorf("SAM's folder lets in %q, want %s and not %s", users, accountName(3), accountName(2))
	}
}

func TestTheRealClearRemovesWhatAUserLeft(t *testing.T) {
	plantingRoots(t)
	// A number no Mac this runs on has a user for, so the clear's own kill finds nothing to end.
	const number = 990
	name, id := accountName(number), firstUserID+number
	_, a := chatsLayout(t)
	left := []string{
		filepath.Join(scheduleRoot, "tabs", name),
		filepath.Join(launchdRecords, "loginitems."+strconv.Itoa(id)+".plist"),
		filepath.Join(mailRoot, name),
	}
	other := filepath.Join(scheduleRoot, "tabs", accountName(number+1))
	turnedOffRecord := filepath.Join(launchdRecords, "disabled."+strconv.Itoa(id)+".plist")
	for _, path := range append(slices.Clone(left), other, turnedOffRecord) {
		if err := os.WriteFile(path, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(path) })
	}
	listing := "IPC status from <running system>\nT     ID     KEY        MODE       OWNER    GROUP  CREATOR   CGROUP\nMessage Queues:\n" +
		"q  65536 0x1 --rw-------  " + name + " staff " + name + " staff 0 0 2048 0 0 no-entry no-entry 10:01:02\n" +
		"q  -A 0x1 --rw-------  " + name + " staff " + name + " staff 0 0 2048 0 0 no-entry no-entry 10:01:02\n" +
		"Shared Memory:\n" +
		"m  65537 0x2 --rw-------  " + name + " staff " + accountName(number+1) + " staff 1 4096 0 0 10:01:03\n" +
		"m  65538 0x3 --rw-------  owner staff owner staff 1 4096 0 0 10:01:03\n"
	var ran [][]string
	was, wasRun, wasList := hostOutput, hostRun, listMounts
	t.Cleanup(func() { hostOutput, hostRun, listMounts = was, wasRun, wasList })
	hostOutput = func(_ context.Context, tool string, _ ...string) (string, error) {
		switch tool {
		case "/usr/bin/ipcs":
			return listing, nil
		case "/bin/launchctl": // one job turned off, one turned on, one with a label SAM does not pass on
			return turnedOffList("com.example.off", "disabled", "com.example.on", "enabled", "user/0/x", "disabled"), nil
		}
		return "", fmt.Errorf("unexpected %s", tool)
	}
	hostRun = func(_ context.Context, tool string, args ...string) error {
		ran = append(ran, append([]string{tool}, args...))
		return nil
	}
	listMounts = func(uid int) ([]mounted, error) {
		if uid != id {
			return []mounted{{point: "/Volumes/Owner", from: "/dev/disk3s1"}}, nil
		}
		return []mounted{{point: "/private/tmp/-A\nb", from: "/dev/disk5s1"}}, nil
	}
	if err := (macJanitor{}).clear(t.Context(), a, number); err != nil {
		t.Fatal(err)
	}
	for _, path := range left {
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s is still there (%v)", path, err)
		}
	}
	if _, err := os.Lstat(other); err != nil {
		t.Errorf("the table of another user went: %v", err)
	}
	// launchd keeps its record of the jobs turned off, with them turned on again: the clear leaves it.
	if _, err := os.Lstat(turnedOffRecord); err != nil {
		t.Errorf("the clear touched launchd's record of the jobs turned off: %v", err)
	}
	want := [][]string{
		{"/bin/launchctl", "enable", "user/" + strconv.Itoa(id) + "/com.example.off"}, // one argument, no shell
		{"/usr/bin/crontab", "-u", name, "-r"},
		{"/usr/bin/ipcrm", "-q", "65536"},
		{"/usr/bin/ipcrm", "-m", "65537"},
		{"/usr/sbin/diskutil", "unmount", "force", "/dev/disk5s1"},
	}
	if !slices.EqualFunc(ran, want, slices.Equal) {
		t.Errorf("the clear ran %q, want %q", ran, want)
	}
}

// slowJanitor's check takes as long as it is let.
type slowJanitor struct{ plantedJanitor }

func (j *slowJanitor) leftovers(ctx context.Context, _ accountLauncher, _ int, _ bool) error {
	<-ctx.Done()
	return fmt.Errorf("the check ran out of time: %w", ctx.Err())
}

func TestACheckThatRunsOutOfTimeCouldNotLook(t *testing.T) {
	for value, want := range map[string]time.Duration{"": 2 * time.Minute, "30s": 30 * time.Second, "0s": 2 * time.Minute, "1h": time.Hour} {
		if got := durationSetting(accountCheckTimeoutEnv, value, defaultAccountCheckTimeout, time.Second); got != want {
			t.Errorf("%q gives %v, want %v", value, got, want)
		}
	}
	if accountCheckTimeout != 2*time.Minute {
		t.Errorf("the check is bounded at %v", accountCheckTimeout)
	}
	was, wasBound := janitor, accountCheckTimeout
	t.Cleanup(func() { janitor, accountCheckTimeout = was, wasBound })
	janitor, accountCheckTimeout = &slowJanitor{}, 50*time.Millisecond
	l, _ := onAMac(t)
	if err := os.MkdirAll(l.layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	janitor = withJanitor(t) // the chat starts with a quick check
	first := newChat(t, l, "A")
	janitor = &slowJanitor{}
	started := time.Now()
	if err := l.Remove(t.Context(), "A"); err == nil {
		t.Fatal("a chat whose check ran out of time was removed")
	}
	if took := time.Since(started); took > 10*time.Second {
		t.Errorf("the release took %v", took)
	}
	note, waiting := l.layout.waiting(first, time.Now())
	if !waiting || note.State != stateCouldNotLook || l.layout.isRetired(first) {
		t.Errorf("after a check that ran out of time the note is %+v (waiting %v), retired %v", note, waiting, l.layout.isRetired(first))
	}
}

// A chat that sleeps keeps its files in the shared places, so the check after its processes ended does
// not look for them there; the check when its number is given up does.
func TestTheCheckOfASleepLeavesTheFilesInTheSharedPlaces(t *testing.T) {
	none := exec.Command("/bin/sh", "-c", "exit 1").Run() // pgrep: no process
	l, _ := onAMac(t)
	check := onTheCheck{pgrepErr: none, files: "/private/tmp/build.log\n"}
	check.use(t)
	if err := (macJanitor{}).leftovers(t.Context(), l, 4, false); err != nil {
		t.Errorf("the check of a sleep looked for the chat's files: %v", err)
	}
	if err := (macJanitor{}).leftovers(t.Context(), l, 4, true); !isFound(err) {
		t.Errorf("the check of a release did not find the file left: %v", err)
	}
}

// A clear that cannot look at launchd's record of the user's login items says so, so the number waits.
func TestAClearThatCannotLookAtLaunchdsRecordFails(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can look into a folder closed to everybody")
	}
	plantingRoots(t)
	const number = 990
	_, a := chatsLayout(t)
	was, wasRun, wasList := hostOutput, hostRun, listMounts
	t.Cleanup(func() { hostOutput, hostRun, listMounts = was, wasRun, wasList })
	hostOutput = func(_ context.Context, tool string, _ ...string) (string, error) {
		if tool == "/usr/bin/ipcs" {
			return "IPC status from <running system>\n", nil
		}
		return "", fmt.Errorf("unexpected %s", tool)
	}
	hostRun = func(context.Context, string, ...string) error { return nil }
	listMounts = func(int) ([]mounted, error) { return nil, nil }
	if err := (macJanitor{}).clear(t.Context(), a, number); err != nil {
		t.Fatalf("control: with launchd's record readable the clear gave %v", err)
	}
	if err := os.Chmod(launchdRecords, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(launchdRecords, 0o700) })
	err := (macJanitor{}).clear(t.Context(), a, number)
	if err == nil || !strings.Contains(err.Error(), "could not look at launchd's record") {
		t.Errorf("a clear that could not look at launchd's record gave %v", err)
	}
}
