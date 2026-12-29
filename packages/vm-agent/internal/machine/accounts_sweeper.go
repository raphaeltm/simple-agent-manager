package machine

// One walk at a time looks for the files of every number whose release waits for it (FILES 3), over
// as many tries of the releases as it needs: it goes on where the last try stopped, folder by folder
// right in each place it walks. A try that got further is followed by the next one soon; one that got
// nowhere waits as long as any other try that failed. The walk's progress is kept by the service while
// it runs; a service that starts again walks from the start.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	// sweepRetryPause is how soon a release whose walk got further in its last try is tried again.
	sweepRetryPause = 15 * time.Second
	// sweepRecordSkippedLimit bounds how many skipped places the record names.
	sweepRecordSkippedLimit = 100
)

// The bounds of the walk, each a setting (durationSetting): a value that is not a duration between its
// least and a day keeps the default.
const (
	// sweepTryTimeout bounds how long one try of a release waits for the walk, which goes on without
	// it, out of containerRemoveTimeout in all: the rest is for the other steps and the check.
	defaultSweepTryTimeout = time.Minute
	sweepTryTimeoutEnv     = "SAM_ACCOUNT_SWEEP_TRY_TIMEOUT"
	// sweepPassTimeout bounds one pass. The walk and its checks take about 70 minutes at the outer
	// limit assumed (see the task's arithmetic); one that is not done by then, because others keep
	// making folders faster than it walks, ends, and its numbers wait for the next pass.
	defaultSweepPassTimeout = 3 * time.Hour
	sweepPassTimeoutEnv     = "SAM_ACCOUNT_SWEEP_PASS_TIMEOUT"
	// inventoryTimeout bounds one list of the folders open to everybody. The test Mac's whole data
	// volume (873,161 entries) took 34 s; 50M entries at that rate take about 32 min, and twice that
	// cold.
	defaultInventoryTimeout = 2 * time.Hour
	inventoryTimeoutEnv     = "SAM_ACCOUNT_SWEEP_LIST_TIMEOUT"
)

// Tests shorten them.
var (
	sweepTryTimeout  = sweepTryTimeoutSetting(os.Getenv(sweepTryTimeoutEnv))
	sweepPassTimeout = sweepPassTimeoutSetting(os.Getenv(sweepPassTimeoutEnv))
	inventoryTimeout = inventoryTimeoutSetting(os.Getenv(inventoryTimeoutEnv))
)

func sweepPassTimeoutSetting(value string) time.Duration {
	return durationSetting(sweepPassTimeoutEnv, value, defaultSweepPassTimeout, time.Minute)
}

func inventoryTimeoutSetting(value string) time.Duration {
	return durationSetting(inventoryTimeoutEnv, value, defaultInventoryTimeout, time.Minute)
}

// sweepTryTimeoutSetting reads sweepTryTimeout; more than containerRemoveTimeout, the bound of the
// whole release, acts as that.
func sweepTryTimeoutSetting(value string) time.Duration {
	return min(durationSetting(sweepTryTimeoutEnv, value, defaultSweepTryTimeout, time.Second), containerRemoveTimeout)
}

// sweepMaxChecks bounds the checks after a walk. A check that still comes upon files of the users
// means someone keeps moving them about; past this many the numbers wait for the next pass. Tests
// lower it.
var sweepMaxChecks = 5

// sweepSkipped are places the walk leaves out: the keychain service keeps a file there for every user,
// which the user cannot make anywhere else, and macOS lets no chat into the others, though they look
// open to everybody (checked on macOS 27.3).
var sweepSkipped = []string{
	"/private/var/db/mds/messages",
	"/private/var/OOPJit",
	"/private/var/db/AppleIntelligencePlatform",
	"/private/var/protected/trustd/private",
}

// sweepRoots lists where a release looks for the files of its user: the places open to every user,
// the folders of all chats, which their chats can open to others, and the folders macOS keeps in
// /private/var/folders for SAM's users. Tests replace it.
var sweepRoots = func(a accountLauncher) []string {
	roots := slices.Concat(sharedFolders, []string{a.layout.Chats()})
	temp, _ := filepath.Glob("/private/var/folders/*/*")
	for _, path := range temp {
		var st unix.Stat_t
		if unix.Lstat(path, &st) == nil && isDir(&st) && st.Uid >= firstUserID && st.Uid <= firstUserID+accountLimit {
			roots = append(roots, path)
		}
	}
	return roots
}

// files is the service's one walk for the files of released numbers.
var files = newFileSweeper()

// sweepUserOf is the user ID of a number; tests give their own. sweepWalked, sweepLooked and
// sweepListed are passed to each walk.
var (
	sweepUserOf                           = func(number int) uint32 { return uint32(firstUserID + number) }
	sweepWalked, sweepLooked, sweepListed func(path string)
)

type fileSweeper struct {
	mu sync.Mutex
	// wanting holds each number whose release asks for the walk, from when it first asked.
	wanting map[int]time.Time
	// inventory lists the folders open to everybody elsewhere on the Mac.
	inventory sweepInventory
	// cleared holds when the walk began that last found nothing of a number left, and stuck what the
	// last walk could not remove of it.
	cleared map[int]time.Time
	stuck   map[int]string
	// waits holds why the last walk that ended proves nothing of a number: it could not look
	// everywhere, or files of the users were still moved about in its last check.
	waits map[int]string
	// pass is the walk under way, if any.
	pass *sweepPass
}

func newFileSweeper() *fileSweeper {
	return &fileSweeper{wanting: map[int]time.Time{}, cleared: map[int]time.Time{}, stuck: map[int]string{}, waits: map[int]string{}}
}

// sweepPending is why a release waits for the walk. progress says the walk got further in this try.
type sweepPending struct {
	what     string
	progress bool
}

func (p sweepPending) Error() string { return p.what }

// sweepPass is one walk of all the roots for a set of numbers, then checks of the folders, at most
// sweepMaxChecks, until one finds no folder changed since the round before it began, or nothing of the
// users in those that did. Round 0 is the walk. It runs to the end on a goroutine of its own, however
// many tries of releases come and go meanwhile; done is closed then.
type sweepPass struct {
	numbers []int
	users   sweepUsers
	roots   []string
	started time.Time
	layout  Layout
	walked  func(path string)
	looked  func(path string)
	listed  func(path string)
	parents map[inodeKey]sweepParent
	done    chan struct{}

	mu        sync.Mutex // what describe reads while the pass runs; the rest is the pass's own until done
	round     int
	rootsDone int
	// roundStarted is when this round began, and since when the round before it did: a check looks
	// again at the folders changed since then.
	roundStarted, since time.Time
	changed, found      int
	// missed counts what this round could not prove anything of (sweepWalk.missed), and foundBy what it
	// removed of each user.
	missed  int
	foundBy map[uint32]int
	tally   map[uint32]*sweepTally
	blind   []string
	skipped map[string]bool
	entries int
	// unsettled: the last check still removed files of the users. overdue: the pass ran out of time.
	unsettled, overdue bool
	taken              []takenFolder
}

// newPass makes the pass for the releases that asked by since, when the list of open folders it walks
// began after; a release that asked later waits for the next pass and its list.
func (s *fileSweeper) newPass(a accountLauncher, now time.Time, open []string, since time.Time) *sweepPass {
	p := &sweepPass{users: sweepUsers{}, roots: slices.Concat(sweepRoots(a), open), started: now, roundStarted: now, since: now,
		layout: a.layout, walked: sweepWalked, looked: sweepLooked, listed: sweepListed, parents: map[inodeKey]sweepParent{}, done: make(chan struct{}),
		tally: map[uint32]*sweepTally{}, foundBy: map[uint32]int{}, skipped: map[string]bool{}}
	for number, asked := range s.wanting {
		if at, ok := s.cleared[number]; ok && !at.Before(asked) {
			continue // its release learns that at its next try
		}
		if asked.After(since) {
			continue // a folder opened to everybody after the list began may hold its files
		}
		p.numbers = append(p.numbers, number)
		p.users[sweepUserOf(number)] = true
	}
	slices.Sort(p.numbers)
	return p
}

// try is a release's turn with the walk. It returns nil once a walk that began after the release first
// asked ended with nothing of the number's user left; from then on the number is not in any walk, so it
// can go to the next chat. The caller has ended the user, so nothing of it adds files while it walks.
// A try waits for the walk under way at most until ctx or sweepTryTimeout ends; the walk goes on, and
// one that does not cover the number is followed by one that does.
func (s *fileSweeper) try(ctx context.Context, a accountLauncher, number int) error {
	ctx, cancel := context.WithTimeout(ctx, sweepTryTimeout)
	defer cancel()
	s.mu.Lock()
	if _, ok := s.wanting[number]; !ok {
		s.wanting[number] = time.Now()
	}
	for {
		if s.pass != nil && s.pass.ended() {
			s.settlePass(s.pass)
			s.pass = nil
		}
		if s.pass == nil || !slices.Contains(s.pass.numbers, number) {
			if err, ok := s.result(number); ok {
				s.mu.Unlock()
				return err
			}
		}
		if s.pass == nil {
			// The list of the folders open to everybody begins after the last of the releases asked,
			// when their users had ended: no folder opened to everybody since can have files of them.
			since, roots := s.latestWant(), sweepRoots(a)
			s.mu.Unlock()
			open, err := s.inventory.newerThan(ctx, since, roots)
			if err != nil {
				return err
			}
			s.mu.Lock()
			if s.pass == nil {
				s.pass = s.newPass(a, time.Now(), open, since)
				go s.pass.run()
			}
			continue
		}
		p := s.pass
		s.mu.Unlock()
		select {
		case <-p.done:
			s.mu.Lock()
		case <-ctx.Done():
			return sweepPending{what: "files of the workspace are still looked for: " + p.describe(), progress: true}
		}
	}
}

func (p *sweepPass) ended() bool {
	select {
	case <-p.done:
		return true
	default:
		return false
	}
}

// settlePass records what a walk that ended found of each of its numbers.
func (s *fileSweeper) settlePass(p *sweepPass) {
	var waits string
	switch {
	case len(p.blind) > 0:
		waits = fmt.Sprintf("could not look for files of the workspace in %d folders, such as %s; the number stays unused until a walk can look there: close that folder to other users, or remove it, and the next walk tries again", len(p.blind), p.blind[0])
	case p.overdue:
		waits = fmt.Sprintf("the walk for files of released workspaces did not end within %s; the number stays unused until a walk ends: a very large or growing tree in the shared folders slows it, and the next walk tries again", sweepPassTimeout)
	case p.unsettled:
		waits = fmt.Sprintf("files of released workspaces were still being moved after %d checks of the folders; the next walk tries again, once they stop", p.round)
	}
	for _, number := range p.numbers {
		t := p.tally[sweepUserOf(number)]
		// When only files of other users were still moved about, the last check found nothing of this
		// one, as in a pass that ended on its own.
		settled := p.unsettled && p.missed == 0 && p.foundBy[sweepUserOf(number)] == 0
		switch {
		case waits != "" && !settled:
			s.waits[number] = waits // proves nothing of it
		case t != nil && t.stuckN > 0:
			delete(s.waits, number)
			s.stuck[number] = fmt.Sprintf("%d files of the workspace could not be removed, such as %s", t.stuckN, t.stuck[0])
		default:
			delete(s.waits, number)
			delete(s.stuck, number)
			s.cleared[number] = p.started
		}
	}
	p.record()
}

// sweepRecord is what the last walk that ended did, for the service's log and `machine accounts`.
type sweepRecord struct {
	Ended     time.Time `json:"ended"`
	Began     time.Time `json:"began"`
	Numbers   []int     `json:"numbers"`
	Places    int       `json:"places"`
	Entries   int       `json:"entries"`
	Checks    int       `json:"checks"`
	Removed   int       `json:"removed"`
	Emptied   int       `json:"emptied"`
	TakenAway int       `json:"takenAway"`
	Stuck     int       `json:"stuck"`
	Blind     int       `json:"blind"`
	Skipped   int       `json:"skipped"`
	SkippedAt []string  `json:"skippedAt,omitempty"`
}

func (l Layout) sweepRecord() string { return filepath.Join(l.State(), "sweep.json") }

func (p *sweepPass) record() {
	r := sweepRecord{Ended: time.Now(), Began: p.started, Numbers: p.numbers, Places: len(p.roots), Entries: p.entries,
		Checks: p.round, Blind: len(p.blind), Skipped: len(p.skipped)}
	for _, t := range p.tally {
		r.Removed, r.Emptied, r.Stuck, r.TakenAway = r.Removed+t.removed, r.Emptied+t.emptied, r.Stuck+t.stuckN, r.TakenAway+t.takenAway
	}
	skipped := slices.Sorted(maps.Keys(p.skipped))
	r.SkippedAt = skipped[:min(len(skipped), sweepRecordSkippedLimit)]
	slog.Info("machine: a walk for files of released workspaces ended", "numbers", r.Numbers, "places", r.Places,
		"entries", r.Entries, "checks", r.Checks, "removed", r.Removed, "emptied", r.Emptied, "takenAway", r.TakenAway, "stuck", r.Stuck,
		"blind", r.Blind, "skipped", r.Skipped, "took", r.Ended.Sub(r.Began).Round(time.Second))
	data, err := json.Marshal(r)
	if err == nil {
		if err = os.MkdirAll(p.layout.State(), 0o700); err == nil {
			err = writePrivate(p.layout.sweepRecord(), append(data, '\n'))
		}
	}
	if err != nil {
		slog.Warn("machine: could not record the walk for files", "error", err)
	}
}

// result is what the last walk that ended says of a number, if it says anything.
func (s *fileSweeper) result(number int) (error, bool) {
	if why, ok := s.waits[number]; ok {
		delete(s.waits, number) // the next try walks again
		return errors.New(why), true
	}
	if why, ok := s.stuck[number]; ok {
		delete(s.stuck, number)
		return planted{why}, true
	}
	if at, ok := s.cleared[number]; ok && !at.Before(s.wanting[number]) {
		s.forget(number)
		return nil, true
	}
	return nil, false
}

// latestWant is when the last of the releases waiting for the walk first asked.
func (s *fileSweeper) latestWant() time.Time {
	var latest time.Time
	for _, at := range s.wanting {
		if at.After(latest) {
			latest = at
		}
	}
	return latest
}

// forget takes a number out of every later walk; its release no longer waits for one.
func (s *fileSweeper) forget(number int) {
	delete(s.wanting, number)
	delete(s.cleared, number)
	delete(s.stuck, number)
	delete(s.waits, number)
}

// run walks to the end, on a thread whose disk reads and writes come behind everything else.
func (p *sweepPass) run() {
	defer close(p.done)
	_ = throttleThisThread() // a walk at normal priority is slower for the others, not wrong
	defer p.tidyTaken()
	ctx, cancel := context.WithTimeout(context.Background(), sweepPassTimeout)
	defer cancel()
	skip, own := skippedBySweep(), p.ownFolders()
	for {
		for _, root := range p.roots {
			walk := newSweepWalk(p.users)
			walk.skip, walk.ownFolders, walk.protected, walk.parents = skip, own, protectedIn(p.layout.Chats()), p.parents
			walk.verify, walk.since, walk.walked, walk.looked, walk.listed, walk.round = p.round > 0, p.since, p.walked, p.looked, p.listed, p.round
			err := walk.root(ctx, root) // only an ended context stops a walk early
			p.add(walk)
			if err != nil {
				p.mu.Lock()
				p.overdue = true
				p.mu.Unlock()
				return
			}
		}
		p.mu.Lock()
		// The users of the numbers have no processes left, so nothing of theirs is made while this
		// runs: others can only move what is there, which leaves the folders it went to changed. A
		// check that looked into every changed folder and removed nothing of the users ends the pass,
		// even while others keep changing folders, as they do in /tmp all the time.
		switch {
		case p.round > 0 && p.missed == 0 && (p.changed == 0 || p.found == 0):
		case len(p.blind) > 0: // what it could not look into stays unseen in every check
		case p.round >= sweepMaxChecks:
			// Files of the users were still being moved about: the numbers of those users, or all of them
			// when this round could not prove something, wait for the next pass (settlePass).
			p.unsettled = true
		default:
			p.round, p.since, p.roundStarted = p.round+1, p.roundStarted, time.Now()
			p.rootsDone, p.changed, p.found, p.missed, p.foundBy = 0, 0, 0, 0, map[uint32]int{}
			p.mu.Unlock()
			continue
		}
		p.mu.Unlock()
		return
	}
}

func (l Layout) sweepTaken() string { return filepath.Join(l.State(), "sweep-taken.json") }

// tidyTaken removes the folders earlier passes took away that are empty by now, and records those of
// this pass, for the next one.
func (p *sweepPass) tidyTaken() {
	var earlier, kept []takenFolder
	if data, err := os.ReadFile(p.layout.sweepTaken()); err == nil {
		if err := json.Unmarshal(data, &earlier); err != nil {
			slog.Warn("machine: could not read the folders taken away", "error", err)
		}
	}
	seen := map[takenFolder]bool{}
	for _, f := range slices.Concat(earlier, p.taken) {
		if !seen[f] && !removeTakenAway(f) {
			kept = append(kept, f)
		}
		seen[f] = true
	}
	var err error
	if len(kept) == 0 {
		if err = os.Remove(p.layout.sweepTaken()); errors.Is(err, os.ErrNotExist) {
			err = nil
		}
	} else if data, marshalErr := json.Marshal(kept); marshalErr != nil {
		err = marshalErr
	} else if err = os.MkdirAll(p.layout.State(), 0o700); err == nil {
		err = writePrivate(p.layout.sweepTaken(), data)
	}
	if err != nil {
		slog.Warn("machine: could not record the folders taken away", "error", err)
	}
}

func (p *sweepPass) add(walk *sweepWalk) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.rootsDone++
	for uid, t := range walk.tally {
		sum := p.tally[uid]
		if sum == nil {
			sum = &sweepTally{}
			p.tally[uid] = sum
		}
		sum.removed += t.removed
		sum.emptied += t.emptied
		sum.takenAway += t.takenAway
		sum.stuckN += t.stuckN
		p.foundBy[uid] += t.found
		sum.stuck = append(sum.stuck, t.stuck[:min(len(t.stuck), sweepStuckLimit-len(sum.stuck))]...)
	}
	p.blind = append(p.blind, walk.blind...)
	for _, path := range walk.skipped {
		p.skipped[path] = true
	}
	p.changed += walk.changed
	p.taken = append(p.taken, walk.taken...)
	p.found += walk.found
	p.missed += walk.missed
	p.entries += walk.entries
}

func (p *sweepPass) describe() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	phase := "walking"
	if p.round > 0 {
		phase = fmt.Sprintf("check %d", p.round)
	}
	return fmt.Sprintf("%s, %d of %d places done, %d entries, begun %s", phase, p.rootsDone, len(p.roots), p.entries, p.started.UTC().Format(time.RFC3339))
}

// ownFolders are the chat folders of the pass's own numbers (sweepWalk.ownFolders). Those still hold
// the chat's home, with folders macOS lets no service delete, and the release deletes them next
// (deleteSlotDir, vacate) before the link that holds the number goes; files of the users in them, the
// chat's own and those others put in folders it opened, are still closed, emptied and removed. Known
// by file, under every path.
func (p *sweepPass) ownFolders() map[inodeKey]bool {
	own := map[inodeKey]bool{}
	for _, number := range p.numbers {
		var st unix.Stat_t
		if unix.Lstat(filepath.Join(p.layout.Chats(), strconv.Itoa(number)), &st) == nil && isDir(&st) {
			own[keyOf(&st)] = true
		}
	}
	return own
}

// skippedBySweep says which folders are the places left out. It knows them by file, since the same
// folder has more than one path (in /System/Volumes/Data, where the list of open folders finds it),
// and by path for those macOS does not let even root look at.
func skippedBySweep() func(path string, st *unix.Stat_t) bool {
	files := map[inodeKey]bool{}
	for _, path := range sweepSkipped {
		var st unix.Stat_t
		if unix.Lstat(path, &st) == nil {
			files[keyOf(&st)] = true
		}
	}
	return func(path string, st *unix.Stat_t) bool {
		return files[keyOf(st)] || slices.Contains(sweepSkipped, strings.TrimPrefix(path, dataVolume))
	}
}

// protectedFromSweep says whether a folder the walk could not open is one macOS keeps from every
// program that is not its own, root included (its system folders, data vaults and sandboxes), that no
// chat's user can write in either. That holds when macOS does not even let root look at the folder,
// which it does to every program without Apple's permission (no chat's user could make a file in any
// of the 23 such folders of the test Mac, macOS 27.3), or when the folder's owner, group and mode keep
// every chat's user out. The folders macOS keeps for a chat's user in /private/var/folders are the
// exception: macOS's own programs write there as that user. Any other folder that keeps the walk out
// makes the numbers wait, with the folder named.
func protectedFromSweep(path string, st *unix.Stat_t, err error) bool {
	switch {
	case !errors.Is(err, syscall.EPERM):
		return false
	case st == nil || !chatsMay(st, 0o2):
		return true
	}
	return inChatsTemp(path)
}

// protectedIn is protectedFromSweep for the chat folders under chats, and also leaves out a folder in
// the Library of a chat's home that macOS keeps even from root, as Apple's developer tools make them
// (vacate leaves them too, onlyGuardedLeft). Unlike the others, the chat's own user can write there,
// so this holds only while nobody else can get to it: the folder, and each one from the chat's folder
// down to it, is the chat's own and closed to everybody else. Otherwise the numbers wait, with the
// folder named.
func protectedIn(chats string) func(path string, st *unix.Stat_t, err error) bool {
	return func(path string, st *unix.Stat_t, err error) bool {
		return protectedFromSweep(path, st, err) || (errors.Is(err, syscall.EPERM) && st != nil && inClosedLibrary(chats, path, st))
	}
}

// inClosedLibrary says whether path is a folder below chats/N/home/Library that, like every folder on
// its way from chats/N, belongs to N's user and lets nobody else in.
func inClosedLibrary(chats, path string, st *unix.Stat_t) bool {
	sep := string(filepath.Separator)
	rest, ok := strings.CutPrefix(strings.TrimPrefix(path, dataVolume), chats+sep)
	parts := strings.Split(rest, sep)
	if !ok || len(parts) < 4 || parts[1] != "home" || parts[2] != "Library" {
		return false
	}
	number, err := strconv.Atoi(parts[0])
	if err != nil || number < 0 || number >= accountLimit || strconv.Itoa(number) != parts[0] {
		return false
	}
	owner := sweepUserOf(number)
	closed := func(st *unix.Stat_t) bool { return isDir(st) && st.Uid == owner && uint32(st.Mode)&0o077 == 0 }
	if !closed(st) {
		return false
	}
	folder := strings.TrimSuffix(path, sep+rest)
	for _, name := range parts[:len(parts)-1] {
		folder = filepath.Join(folder, name)
		var on unix.Stat_t
		if unix.Lstat(folder, &on) != nil || !closed(&on) {
			return false
		}
	}
	return true
}

// chatsMay says whether a chat's user has the access in bits (0o2 write) to a folder, by its owner,
// group and mode.
func chatsMay(st *unix.Stat_t, bits uint16) bool {
	return uint16(st.Mode)&bits != 0 || (isChatID(st.Uid) && uint16(st.Mode)&(bits<<6) != 0) ||
		(isChatID(st.Gid) && uint16(st.Mode)&(bits<<3) != 0)
}

func isChatID(id uint32) bool { return id >= firstUserID && id <= firstUserID+accountLimit }

// inChatsTemp says whether a path is below a folder that macOS keeps in /private/var/folders for a
// chat's user.
var inChatsTemp = func(path string) bool {
	rest, ok := strings.CutPrefix(strings.TrimPrefix(path, dataVolume), "/private/var/folders/")
	parts := strings.SplitN(rest, "/", 3)
	if !ok || len(parts) < 3 {
		return false
	}
	var st unix.Stat_t
	return unix.Lstat(filepath.Join("/private/var/folders", parts[0], parts[1]), &st) == nil && isChatID(st.Uid)
}

// sweepShared walks the shared folders for what a user left before a new chat has its number: once,
// without the checks of the folders, which the full walk of a release does.
func sweepShared(ctx context.Context, uid int) error {
	walk := newSweepWalk(sweepUsers{uint32(uid): true})
	walk.skip, walk.protected, walk.onlyUnlink, walk.walked = skippedBySweep(), protectedFromSweep, true, sweepWalked
	got := make(chan error, 1)
	go func() {
		_ = throttleThisThread()
		var failed error
		for _, root := range sharedFolders {
			if err := walk.root(ctx, root); err != nil {
				failed = err
				break
			}
		}
		got <- failed
	}()
	if err := <-got; err != nil {
		return fmt.Errorf("could not look for files of the workspace: %w", err)
	}
	if t := walk.tally[uint32(uid)]; t != nil && t.stuckN > 0 {
		return fmt.Errorf("%d files of the workspace could not be removed, such as %s", t.stuckN, t.stuck[0])
	}
	if len(walk.blind) > 0 {
		return fmt.Errorf("could not look for files of the workspace in %s", strings.Join(walk.blind[:min(len(walk.blind), 3)], ", "))
	}
	return nil
}
