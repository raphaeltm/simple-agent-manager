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
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	// sweepTryTimeout bounds the walk in one try of a release, which has containerRemoveTimeout in all:
	// the rest is for the other steps and the check.
	sweepTryTimeout = time.Minute
	// sweepRetryPause is how soon a release whose walk got further in its last try is tried again.
	sweepRetryPause = 15 * time.Second
	// sweepRecordSkippedLimit bounds how many skipped places the record names.
	sweepRecordSkippedLimit = 100
)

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

// sweepUserOf is the user ID of a number; tests give their own. sweepWalked is passed to each walk.
var (
	sweepUserOf = func(number int) uint32 { return uint32(firstUserID + number) }
	sweepWalked func(path string)
)

type fileSweeper struct {
	mu sync.Mutex
	// wanting holds each number whose release asks for the walk, from when it first asked, and started
	// when its chat started.
	wanting map[int]time.Time
	started map[int]time.Time
	// inventory lists the folders open to everybody elsewhere on the Mac.
	inventory sweepInventory
	// cleared holds when the walk began that last found nothing of a number left, and stuck what the
	// last walk could not remove of it.
	cleared map[int]time.Time
	stuck   map[int]string
	// blind is why the last walk that ended could not look everywhere, for numbers stuck with "".
	blind string
	// pass is the walk under way, if any.
	pass *sweepPass
}

func newFileSweeper() *fileSweeper {
	return &fileSweeper{wanting: map[int]time.Time{}, started: map[int]time.Time{}, cleared: map[int]time.Time{}, stuck: map[int]string{}}
}

// sweepPending is why a release waits for the walk. progress says the walk got further in this try.
type sweepPending struct {
	what     string
	progress bool
}

func (p sweepPending) Error() string { return p.what }

// sweepPass is one walk of all the roots for a set of numbers, then checks of the folders until one
// finds none changed since the round before it began. Round 0 is the walk.
type sweepPass struct {
	numbers []int
	users   sweepUsers
	roots   []string
	started time.Time
	round   int
	// roundStarted is when this round began, and since when the round before it did: a check looks
	// again at the folders changed since then.
	roundStarted, since time.Time
	doneRoots           map[string]bool
	doneTop             map[string]bool
	changed             int
	ours                map[inodeKey]unix.Timespec
	tally               map[uint32]*sweepTally
	blind               []string
	skipped             map[string]bool
	entries             int
	layout              Layout
	finished            bool
}

func (s *fileSweeper) newPass(a accountLauncher, now time.Time, open []string) *sweepPass {
	p := &sweepPass{users: sweepUsers{}, roots: slices.Concat(sweepRoots(a), open), started: now, roundStarted: now, since: now,
		doneRoots: map[string]bool{}, doneTop: map[string]bool{}, ours: map[inodeKey]unix.Timespec{}, tally: map[uint32]*sweepTally{},
		skipped: map[string]bool{}, layout: a.layout}
	for number, asked := range s.wanting {
		if at, ok := s.cleared[number]; ok && !at.Before(asked) {
			continue // its release learns that at its next try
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
// A try of a number that the walk under way does not cover takes that walk further first, so no
// release waits on the tries of another.
func (s *fileSweeper) try(ctx context.Context, a accountLauncher, number int, chatStarted time.Time) error {
	if !s.mu.TryLock() {
		return sweepPending{what: "another release is looking for files, and this one goes next", progress: true}
	}
	defer s.mu.Unlock()
	if _, ok := s.wanting[number]; !ok {
		s.wanting[number], s.started[number] = time.Now(), chatStarted
	}
	ctx, cancel := context.WithTimeout(ctx, sweepTryTimeout)
	defer cancel()
	progress := false
	for {
		if s.pass == nil || !slices.Contains(s.pass.numbers, number) {
			if err, ok := s.result(number); ok {
				return err
			}
			if s.pass == nil {
				open, err := s.inventory.newerThan(ctx, s.latestStart(), sweepRoots(a))
				if err != nil {
					return err
				}
				s.pass = s.newPass(a, time.Now(), open)
			}
		}
		if s.pass.run(ctx) {
			progress = true
		}
		if !s.pass.finished {
			return sweepPending{what: "files of the workspace are still looked for: " + s.pass.describe(), progress: progress}
		}
		s.settlePass(s.pass)
		s.pass = nil
		progress = true
	}
}

// settlePass records what a walk that ended found of each of its numbers.
func (s *fileSweeper) settlePass(p *sweepPass) {
	for _, number := range p.numbers {
		t := p.tally[sweepUserOf(number)]
		switch {
		case len(p.blind) > 0:
			s.stuck[number] = "" // could not look: none of them is clear
		case t != nil && t.stuckN > 0:
			s.stuck[number] = fmt.Sprintf("%d files of the workspace could not be removed, such as %s", t.stuckN, t.stuck[0])
		default:
			delete(s.stuck, number)
			s.cleared[number] = p.started
		}
	}
	if len(p.blind) > 0 {
		s.blind = fmt.Sprintf("could not look for files of the workspace in %d folders, such as %s", len(p.blind), p.blind[0])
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
		r.Removed, r.Emptied, r.Stuck = r.Removed+t.removed, r.Emptied+t.emptied, r.Stuck+t.stuckN
	}
	skipped := slices.Sorted(maps.Keys(p.skipped))
	r.SkippedAt = skipped[:min(len(skipped), sweepRecordSkippedLimit)]
	slog.Info("machine: a walk for files of released workspaces ended", "numbers", r.Numbers, "places", r.Places,
		"entries", r.Entries, "checks", r.Checks, "removed", r.Removed, "emptied", r.Emptied, "stuck", r.Stuck,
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
	if why, ok := s.stuck[number]; ok {
		delete(s.stuck, number) // the next try walks again
		if why == "" {
			return errors.New(s.blind), true // could not look
		}
		return planted{why}, true
	}
	if at, ok := s.cleared[number]; ok && !at.Before(s.wanting[number]) {
		s.forget(number)
		return nil, true
	}
	return nil, false
}

// latestStart is when the last of the chats whose releases wait started: the list of folders open to
// everybody must have begun after that.
func (s *fileSweeper) latestStart() time.Time {
	var latest time.Time
	for _, at := range s.started {
		if at.After(latest) {
			latest = at
		}
	}
	return latest
}

// forget takes a number out of every later walk; its release no longer waits for one.
func (s *fileSweeper) forget(number int) {
	delete(s.wanting, number)
	delete(s.started, number)
	delete(s.cleared, number)
	delete(s.stuck, number)
}

// run walks for as long as ctx lets it, on a thread whose disk reads and writes come behind
// everything else, and says whether it got further.
func (p *sweepPass) run(ctx context.Context) bool {
	got := make(chan bool, 1)
	go func() {
		_ = throttleThisThread() // a walk at normal priority is slower for the others, not wrong
		got <- p.step(ctx)
	}()
	return <-got
}

func (p *sweepPass) step(ctx context.Context) bool {
	progress := false
	for !p.finished {
		for _, root := range p.roots {
			if p.doneRoots[root] {
				continue
			}
			walk := newSweepWalk(p.users)
			walk.ours, walk.skip, walk.protected = p.ours, skippedBySweep(), protectedFromSweep
			walk.verify, walk.since, walk.walked = p.round > 0, p.since, sweepWalked
			err := walk.root(ctx, root,
				func(name string) bool { return p.doneTop[root+"\x00"+name] },
				func(name string) { p.doneTop[root+"\x00"+name], progress = true, true })
			p.add(walk)
			if err != nil {
				return progress
			}
			p.doneRoots[root], progress = true, true
		}
		if p.round > 0 && p.changed == 0 {
			p.finished = true
			break
		}
		if len(p.blind) > 0 {
			p.finished = true // what it could not look into stays unseen in every check
			break
		}
		p.round, p.since, p.roundStarted = p.round+1, p.roundStarted, time.Now()
		p.doneRoots, p.doneTop, p.changed = map[string]bool{}, map[string]bool{}, 0
	}
	return progress
}

func (p *sweepPass) add(walk *sweepWalk) {
	for uid, t := range walk.tally {
		sum := p.tally[uid]
		if sum == nil {
			sum = &sweepTally{}
			p.tally[uid] = sum
		}
		sum.removed += t.removed
		sum.emptied += t.emptied
		sum.stuckN += t.stuckN
		sum.stuck = append(sum.stuck, t.stuck[:min(len(t.stuck), sweepStuckLimit-len(sum.stuck))]...)
	}
	p.blind = append(p.blind, walk.blind...)
	for _, path := range walk.skipped {
		p.skipped[path] = true
	}
	p.changed += walk.changed
	p.entries += walk.entries
}

func (p *sweepPass) describe() string {
	phase := "walking"
	if p.round > 0 {
		phase = fmt.Sprintf("check %d", p.round)
	}
	return fmt.Sprintf("%s, %d of %d places done, begun %s", phase, len(p.doneRoots), len(p.roots), p.started.UTC().Format(time.RFC3339))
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

// sweepShared is how the shared folders of the check of what a user left are walked before a new
// chat has a number, and in the clear of each release: once, without the checks of the folders, which
// the full walk of a release does.
func sweepShared(ctx context.Context, uid int) error {
	walk := newSweepWalk(sweepUsers{uint32(uid): true})
	walk.skip, walk.protected, walk.onlyUnlink = skippedBySweep(), protectedFromSweep, true
	got := make(chan error, 1)
	go func() {
		_ = throttleThisThread()
		var failed error
		for _, root := range sharedFolders {
			if err := walk.root(ctx, root, nil, nil); err != nil {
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
