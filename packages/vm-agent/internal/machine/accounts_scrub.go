package machine

// What a chat could leave waiting to run after it ends: jobs for cron and at, launchd's records of
// its user, and the Mac's shared memory. A chat has no sandbox, so it can ask for all of these. The
// next chat with the number must find none of it, and a number that cannot be cleared goes to no other
// chat.

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var (
	// scheduleRoot keeps cron's and at's lists and jobs. /usr/lib/cron points here.
	scheduleRoot = "/private/var/at"
	// launchdRecords keeps what launchd remembers of each user, such as the jobs a user turned off.
	launchdRecords = "/private/var/db/com.apple.xpc.launchd"
	// mailRoot keeps a mailbox for each user that got mail, such as the output of a cron job.
	mailRoot = "/private/var/mail"
)

// janitor clears and checks what a user can leave outside its folder; tests replace it.
var janitor accountJanitor = macJanitor{}

// hostOutput runs the Mac's tools for the check (ipcs, pgrep), hostRun those of the clear (crontab,
// ipcrm, diskutil, launchctl enable), listMounts asks the kernel for a user's mounts, and findShared runs find; tests replace
// them.
var (
	hostOutput = output
	hostRun    = command
	listMounts = mountsOf
	findShared = func(ctx context.Context, args []string) (string, string, error) {
		var complaints strings.Builder
		find := exec.CommandContext(ctx, "/usr/bin/find", args...)
		find.Stderr = &complaints
		left, err := find.Output()
		return string(left), complaints.String(), err
	}
)

type accountJanitor interface {
	clear(ctx context.Context, a accountLauncher, number int) error
	// leftovers checks what the clear should have ended or deleted. withFiles: also the user's files in
	// the shared places, which a chat that sleeps keeps.
	leftovers(ctx context.Context, a accountLauncher, number int, withFiles bool) error
}

type macJanitor struct{}

// scheduled lists the jobs of a user for cron and at: its table, its waiting jobs and their output.
func scheduled(name string, id int) ([]string, error) {
	var found []string
	table := filepath.Join(scheduleRoot, "tabs", name)
	if _, err := os.Lstat(table); err == nil {
		found = append(found, table)
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	for _, folder := range []string{"jobs", "spool"} {
		owned, err := ownedIn(filepath.Join(scheduleRoot, folder), id)
		if err != nil {
			return nil, err
		}
		found = append(found, owned...)
	}
	return found, nil
}

// fileOwner says which user owns a file; tests replace it, since they cannot own files as a chat's user.
var fileOwner = func(info fs.FileInfo) (int, bool) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, false
	}
	return int(stat.Uid), true
}

// ownedIn lists what a user owns right inside a folder.
func ownedIn(folder string, id int) ([]string, error) {
	entries, err := os.ReadDir(folder)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var owned []string
	for _, entry := range entries {
		info, err := entry.Info()
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if owner, ok := fileOwner(info); ok && owner == id {
			owned = append(owned, filepath.Join(folder, entry.Name()))
		}
	}
	return owned, nil
}

// launchdLeft lists launchd's record of the user's login items. The jobs it turned off are asked of
// launchd (turnedOff), since the record of those stays, with them turned on again. Only a record that
// is there counts as found; one that cannot be looked at is an error, so the number waits and does not
// retire, since only what the check finds retires it.
func launchdLeft(id int) ([]string, error) {
	path := filepath.Join(launchdRecords, "loginitems."+strconv.Itoa(id)+".plist")
	_, err := os.Lstat(path)
	switch {
	case err == nil:
		return []string{path}, nil
	case errors.Is(err, os.ErrNotExist):
		return nil, nil
	default:
		return nil, fmt.Errorf("could not look at launchd's record of the login items of user %d: %w", id, err)
	}
}

// ipcObject is a message queue (q), shared memory segment (m) or semaphore set (s) of System V.
type ipcObject struct {
	kind, id string
}

// ipcObjects reads ipcs -a: what the user made (CREATOR), and what others made and gave it (OWNER).
// The owner of an object can be changed by whoever made it; its creator cannot. So only what the user
// made counts against its number: another chat cannot make one count. Columns: T ID KEY MODE OWNER
// GROUP CREATOR, then more. ipcs prints a user's name, or its id if it has none.
func ipcObjects(listing string, number int) (made, given []ipcObject) {
	us := []string{accountName(number), strconv.Itoa(firstUserID + number)}
	for line := range strings.Lines(listing) {
		fields := strings.Fields(line)
		if len(fields) < 7 || (fields[0] != "q" && fields[0] != "m" && fields[0] != "s") {
			continue
		}
		if _, err := strconv.Atoi(fields[1]); err != nil {
			continue
		}
		switch object := (ipcObject{fields[0], fields[1]}); {
		case slices.Contains(us, fields[6]):
			made = append(made, object)
		case slices.Contains(us, fields[4]):
			given = append(given, object)
		}
	}
	return made, given
}

// mounted is a file system a user mounted, such as a disk image: where, and from what.
type mounted struct{ point, from string }

// diskDevice matches the device of a disk image or other disk, which the kernel names. A chat names
// its mount points, so a mount is unmounted by its device, never by where it is: a chat could swap a
// folder on the way to a mount point for a link to another disk.
var diskDevice = regexp.MustCompile(`^/dev/disk[0-9]+(s[0-9]+)*$`)

// unmount force-unmounts what the user mounted from a disk. A mount from anything else, such as a
// share, is left: the check finds it, and the number goes to no other chat.
func unmount(ctx context.Context, id int) error {
	mounts, err := listMounts(id)
	if err != nil {
		return err
	}
	var failed error
	for _, m := range mounts {
		if !diskDevice.MatchString(m.from) {
			failed = errors.Join(failed, fmt.Errorf("a mount on %q is not from a disk, and is left", m.point))
			continue
		}
		failed = errors.Join(failed, hostRun(ctx, "/usr/sbin/diskutil", "unmount", "force", m.from))
	}
	return failed
}

// removeCronTable has the system's own tool remove a user's cron jobs. On a Mac whose service has no
// Full Disk Access, deleting the table is refused, while the tool may remove it. The tool runs whether a
// table is seen or not, since that look can be refused too; with no table it only says so. Its failure
// is logged, not a failed step: what it leaves, the check finds (leftovers), and decides on.
// It has its own short bound, so a tool that hangs leaves the clear's time to the steps and the check.
func removeCronTable(ctx context.Context, name string) {
	ctx, cancel := context.WithTimeout(ctx, cronToolTimeout)
	defer cancel()
	err := hostRun(ctx, "/usr/bin/crontab", "-u", name, "-r")
	if err == nil {
		return
	}
	_, lookErr := os.Lstat(filepath.Join(scheduleRoot, "tabs", name))
	if errors.Is(lookErr, os.ErrNotExist) {
		return // there was none
	}
	slog.Warn("machine: the system's tool did not remove the cron jobs of a user", "user", name, "error", err, "look", lookErr)
}

// cronToolTimeout bounds crontab's removal of a user's cron jobs (removeCronTable); atToolTimeout
// bounds atrm's removal of all a user's at jobs, atToolBatch names at a time (removeAtJobs).
const (
	cronToolTimeout = 10 * time.Second
	atToolTimeout   = 30 * time.Second
	atToolBatch     = 256
)

// atJobName matches the name at gives a job's file: its queue's letter, then the job's number and time
// in hex. Only such a name goes to atrm, which takes job numbers and these names.
var atJobName = regexp.MustCompile(`^[a-zA-Z=][0-9a-f]{13}$`)

// removeAtJobs has the system's own tool remove the jobs for at that the clear found as the user's, as
// removeCronTable does for cron: no tool removes one user's at jobs, but atrm removes a job by the
// name of its file. Names go in batches of atToolBatch under one bound for all. What it leaves, the
// clear tries to delete next and the check finds.
func removeAtJobs(ctx context.Context, name string, found []string) {
	var jobs []string
	for _, path := range found {
		if filepath.Dir(path) == filepath.Join(scheduleRoot, "jobs") && atJobName.MatchString(filepath.Base(path)) {
			jobs = append(jobs, filepath.Base(path))
		}
	}
	ctx, cancel := context.WithTimeout(ctx, atToolTimeout)
	defer cancel()
	for batch := range slices.Chunk(jobs, atToolBatch) {
		if err := hostRun(ctx, "/usr/bin/atrm", batch...); err != nil {
			slog.Warn("machine: the system's tool did not remove the at jobs of a user", "user", name, "jobs", len(batch), "error", err)
		}
	}
}

// clear ends the user, then has the system's tools remove its jobs for cron and at (removeCronTable,
// removeAtJobs) and deletes what of them is left, turns on the jobs it turned off in launchd,
// deletes launchd's record of its login items, its mailbox, its System V objects and its mounts. Its files in the places open to every user are the walk's
// (files.try, in release). Each step runs even when one before it failed.
func (macJanitor) clear(ctx context.Context, a accountLauncher, number int) error {
	name, id := accountName(number), firstUserID+number
	failed := errors.Join(a.kill(ctx, number), turnOnAgain(ctx, strconv.Itoa(id)))
	removeCronTable(ctx, name)
	found, err := scheduled(name, id)
	failed = errors.Join(failed, err)
	removeAtJobs(ctx, name, found)
	items, err := launchdLeft(id)
	failed = errors.Join(failed, err)
	// Any user can send mail to another, so the clear deletes the mailbox but the check does not count it.
	for _, path := range slices.Concat(found, items, []string{filepath.Join(mailRoot, name)}) {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			failed = errors.Join(failed, err)
		}
	}
	if listing, err := hostOutput(ctx, "/usr/bin/ipcs", "-a"); err != nil {
		failed = errors.Join(failed, err)
	} else {
		made, given := ipcObjects(listing, number)
		for _, object := range append(made, given...) {
			failed = errors.Join(failed, hostRun(ctx, "/usr/bin/ipcrm", "-"+object.kind, object.id))
		}
	}
	return errors.Join(failed, unmount(ctx, id))
}

// leftover is something of a user that the check found on the Mac. Any other error of the check means
// it could not look, which proves nothing either way: such a number waits, and is not retired.
type leftover struct{ what string }

func (l leftover) Error() string { return l.what }

func isLeftover(err error) bool {
	var found leftover
	return errors.As(err, &found)
}

// planted is something of a user that the check found, but that another chat could have put there: a
// file in a place open to every user, since macOS lets anyone give a file of another user a second
// name there. It keeps the number from the next chat until the clear deletes it, and retires nothing.
type planted struct{ what string }

func (p planted) Error() string { return p.what }

// isFound says whether the check found something, rather than could not look.
func isFound(err error) bool {
	var put planted
	var held heldByLaunchd
	return isLeftover(err) || errors.As(err, &put) || errors.As(err, &held)
}

// leftovers says what of a user is still on this Mac: a process, a job, a System V object it made, a
// mount, a file in the places open to every user, or an entry that lets it into SAM's folders. A number
// with any of it goes to no new chat; only what the user made (leftover) retires it.
func (macJanitor) leftovers(ctx context.Context, a accountLauncher, number int, withFiles bool) error {
	name, id := accountName(number), firstUserID+number
	running, err := hostOutput(ctx, "/usr/bin/pgrep", "-U", strconv.Itoa(id))
	var ended *exec.ExitError
	switch {
	case err == nil:
		return leftover{fmt.Sprintf("processes of %s are still running: %q", name, strings.Join(strings.Fields(running), " "))}
	case !errors.As(err, &ended) || ended.ExitCode() != 1: // 1: none
		return fmt.Errorf("could not list the processes of %s: %w", name, err)
	}
	found, err := scheduled(name, id)
	if err != nil {
		return err
	}
	items, unseen := launchdLeft(id)
	if found = append(found, items...); len(found) > 0 {
		// A Mac without Full Disk Access for the service keeps it from removing them, and a chat there cannot
		// make them either: someone did, over ssh. Say who can remove them.
		return leftover{fmt.Sprintf("jobs of %s are still there, such as %q: remove them as an administrator over ssh", name, found[0])}
	}
	if unseen != nil {
		return unseen // what was found counts first: only a look that found nothing says it could not look
	}
	listing, err := hostOutput(ctx, "/usr/bin/ipcs", "-a")
	if err != nil {
		return err
	}
	if made, _ := ipcObjects(listing, number); len(made) > 0 {
		return leftover{fmt.Sprintf("%s still has shared memory, a message queue or semaphores (%s %s)", name, made[0].kind, made[0].id)}
	}
	mounts, err := listMounts(id)
	if err != nil {
		return err
	}
	if len(mounts) > 0 {
		return leftover{fmt.Sprintf("%s still has something mounted on %q", name, mounts[0].point)}
	}
	for _, path := range []string{a.layout.Chats(), a.layout.BrokerSocket()} {
		users, err := a.access().entries.List(ctx, path)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if slices.Contains(users, name) {
			// Only SAM gives an entry, and the clear took it away: one still there is SAM's to take away at
			// the next try, not something the user made, so it never retires the number.
			return fmt.Errorf("%s may still open %s: SAM could not take its entry away", name, path)
		}
	}
	if withFiles {
		if err := sharedLeft(ctx, strconv.Itoa(id)); err != nil {
			return err
		}
	}
	// launchd last: what it holds keeps the number back but lets the chat go (onlyHeldByLaunchd), so
	// every other check must have found nothing first. Asking it comes after the count of processes too:
	// it makes the user a domain, with a process in it, until the bootout that follows.
	return turnedOffLeft(ctx, name, strconv.Itoa(id))
}

// sharedLeft says whether the user still has a file in the places open to every user. The user's own
// folder in /var/folders is the one macOS keeps.
func sharedLeft(ctx context.Context, id string) error {
	return foundShared(findShared(ctx, sharedLeftArgs(id)))
}

func sharedLeftArgs(id string) []string {
	return slices.Concat([]string{"-P", "-x"}, sharedFolders, []string{"-mindepth", "1", "-uid", id, "!", "-path", "/private/var/db/mds/messages/*", "!", "-type", "d", "-print", "-quit"})
}

// foundShared reads what find said. It complains where macOS lets nobody in, root included, and then
// ends with 1; anything else, such as a time out or another complaint, means it could not look.
func foundShared(out, complaints string, err error) error {
	if first, _, _ := strings.Cut(strings.TrimSpace(out), "\n"); first != "" {
		return planted{fmt.Sprintf("files of the workspace are still there, such as %q", first)}
	}
	var ended *exec.ExitError
	if err == nil {
		return nil
	}
	if !errors.As(err, &ended) || ended.ExitCode() != 1 {
		return fmt.Errorf("could not look for files of the workspace: %w", err)
	}
	for line := range strings.Lines(complaints) {
		// A file can also go while find walks, such as one a running chat deletes.
		if line = strings.TrimSpace(line); !strings.HasSuffix(line, ": Operation not permitted") && !strings.HasSuffix(line, ": No such file or directory") {
			return fmt.Errorf("could not look for files of the workspace: %s", line)
		}
	}
	return nil
}

// claimAttempts bounds how many numbers a new chat tries when earlier chats left some uncleared.
const claimAttempts = 3

// claimCleared gives a new chat a free number, and clears it once more before the chat has it: the
// last chat with the number was cleared when it ended, and this proves that nothing came back since.
// A number that is not clear waits for its next try, as after a release, and the chat tries the next
// number.
//
// A number with a note (one that waited, and whose next try is due) is tried at most once per chat and
// does not count as an attempt: numbers kept back, such as by launchd, must not keep a chat from the
// free numbers above them.
//
// When ctx ends, such as when the workspace is deleted while it starts, the clear under way stops and
// no further number is tried: the deletion waits for the slot's lock, which the start holds.
func (a accountLauncher) claimCleared(ctx context.Context, slotDir string) (int, error) {
	var failed error
	tried := map[int]bool{}
	noted := false
	for attempts := 0; attempts < claimAttempts; {
		if err := ctx.Err(); err != nil {
			return 0, errors.Join(failed, fmt.Errorf("the workspace stopped starting before it had an account: %w", err))
		}
		number, hadNote, err := a.claim(slotDir, tried, !noted)
		if err != nil {
			return 0, errors.Join(failed, err)
		}
		tried[number] = true
		if hadNote {
			noted = true
		} else {
			attempts++
		}
		if err = a.checkClaimed(ctx, slotDir, number); err == nil {
			return number, nil
		}
		failed = errors.Join(failed, err)
		if exists(slotDir) {
			break // a number whose note could not be written keeps the link
		}
	}
	return 0, fmt.Errorf("this Mac could not clear an account for the workspace: %w", failed)
}

// checkClaimed clears and checks a number that claim just gave to slotDir. claim's note says the check
// is under way, so that a service that stops in the middle checks again before the chat starts
// (Prepare).
// When the check fails the link goes, unless the number's note could not be written: then it stays
// taken. A check that ctx stopped could not look, so the number waits; it never retires for that.
func (a accountLauncher) checkClaimed(ctx context.Context, slotDir string, number int) error {
	ctx, cancel := context.WithTimeout(ctx, containerRemoveTimeout)
	checked := a.clearForNew(ctx, number)
	cancel()
	// As on release: clear, the number's waiting note goes; not clear, it waits for its next try. Only
	// something the user made retires it, once every try for clearRetireAfter found such a thing,
	// counted from the first that did (LeftSince). Something seen once may be gone at the next look,
	// such as a process that was still exiting.
	err := a.layout.settle(number, checked, time.Now())
	if err == nil {
		err = checked // retired: settle lets a release go then, but this chat does not get the number
	}
	if errors.As(err, new(noteNotWritten)) {
		// The link keeps the number, and the note of the check stays with it, so the next start checks
		// again instead of taking a number no note marks.
		return err
	}
	if removeErr := os.Remove(a.layout.checking(number)); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
		err = errors.Join(err, removeErr) // the note would check again, and wipe a chat that runs
	}
	if err != nil {
		return errors.Join(err, a.layout.unclaim(slotDir))
	}
	return nil
}

// clearForNew clears what a number's user may have left since its last chat ended. No chat has the
// number, so its entries on SAM's folders go too, as when a chat ends (release): an entry an earlier
// service left, such as one kept while a process of the user ran, would otherwise retire the number.
func (a accountLauncher) clearForNew(ctx context.Context, number int) error {
	steps := errors.Join(janitor.clear(ctx, a, number), a.clearAccount(ctx, number), a.access().dismiss(ctx, number))
	return decide(ctx, a, number, steps, true)
}

// decide runs the check after the steps of a clear. A number is clear when every step worked and the
// check of what is on the Mac finds nothing. Only what the check finds can retire the number
// (isLeftover); a failed step only keeps it from the next chat, since the check does not see all
// that a step does, such as the user's folder in /var/folders. withFiles: as for leftovers.
func decide(ctx context.Context, a accountLauncher, number int, steps error, withFiles bool) error {
	ctx, cancel := context.WithTimeout(ctx, accountCheckTimeout)
	defer cancel()
	return errors.Join(steps, janitor.leftovers(ctx, a, number, withFiles))
}

// unclaim takes back the link that claim made, under the same lock.
func (l Layout) unclaim(slotDir string) error {
	numbering.Lock()
	defer numbering.Unlock()
	if err := os.Remove(slotDir); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
