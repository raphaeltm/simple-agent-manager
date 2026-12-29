package machine

// What a chat could leave waiting to run after it ends: jobs for cron and at, launchd's records of
// its user, and the Mac's shared memory. A chat has no sandbox, so it can ask for all of these. The
// next chat with the number must find none of it, and a number that cannot be cleared goes to no other
// chat.

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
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
	// schedulesMu keeps two chats from writing the deny lists at once.
	schedulesMu sync.Mutex
)

// janitor clears and checks what a user can leave outside its folder; tests replace it.
var janitor accountJanitor = macJanitor{}

// hostOutput runs the Mac's tools for the check (ipcs, pgrep), hostRun those of the clear (ipcrm,
// diskutil), listMounts asks the kernel for a user's mounts, and findShared runs find; tests replace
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

// denySchedules keeps cron and at from taking jobs from the chat's user. Each list names users, one a
// line. A Mac with an allow list lets in only the users on it, and SAM's are not.
func denySchedules(number int) error {
	schedulesMu.Lock()
	defer schedulesMu.Unlock()
	for _, list := range []string{"cron.deny", "at.deny"} {
		if err := addLine(filepath.Join(scheduleRoot, list), accountName(number)); err != nil {
			return err
		}
	}
	return nil
}

// allowSchedulesAgain takes SAM's users off the deny lists, when SAM goes.
func allowSchedulesAgain() error {
	schedulesMu.Lock()
	defer schedulesMu.Unlock()
	var failed error
	for _, list := range []string{"cron.deny", "at.deny"} {
		failed = errors.Join(failed, dropLines(filepath.Join(scheduleRoot, list), func(line string) bool { return accountPattern.MatchString(line) }))
	}
	return failed
}

func addLine(path, line string) error {
	lines, err := readLines(path)
	if err != nil || slices.Contains(lines, line) {
		return err
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND|os.O_CREATE|syscall.O_NOFOLLOW, 0o644)
	if err != nil {
		return err
	}
	text := line + "\n"
	if info, err := file.Stat(); err == nil && info.Size() > 0 && !endsWithNewline(path) {
		text = "\n" + text
	}
	_, err = file.WriteString(text)
	return errors.Join(err, file.Close())
}

func dropLines(path string, drop func(string) bool) error {
	lines, err := readLines(path)
	if err != nil || !slices.ContainsFunc(lines, drop) {
		return err
	}
	kept := slices.DeleteFunc(lines, drop)
	text := strings.Join(kept, "\n")
	if len(kept) > 0 {
		text += "\n"
	}
	return os.WriteFile(path, []byte(text), 0o644)
}

// readLines reads a list. One that is not there is empty.
func readLines(path string) ([]string, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(file)
	if err != nil {
		return nil, err
	}
	var lines []string
	for line := range strings.Lines(string(data)) {
		if line = strings.TrimRight(line, "\r\n"); line != "" {
			lines = append(lines, line)
		}
	}
	return lines, nil
}

func endsWithNewline(path string) bool {
	data, err := os.ReadFile(path)
	return err == nil && (len(data) == 0 || data[len(data)-1] == '\n')
}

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
		if stat, ok := info.Sys().(*syscall.Stat_t); ok && int(stat.Uid) == id {
			owned = append(owned, filepath.Join(folder, entry.Name()))
		}
	}
	return owned, nil
}

// launchdLeft lists launchd's records of the user: the jobs it turned off, and its login items.
func launchdLeft(id int) []string {
	var found []string
	for _, path := range []string{
		filepath.Join(launchdRecords, "disabled."+strconv.Itoa(id)+".plist"),
		filepath.Join(launchdRecords, "loginitems."+strconv.Itoa(id)+".plist"),
	} {
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			found = append(found, path) // one that cannot be looked at counts
		}
	}
	return found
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

// clear ends the user, then deletes its jobs for cron and at, launchd's records of it, its mailbox,
// its System V objects and its mounts. Its files in the places open to every user are the walk's
// (files.try, in release). Each step runs even when one before it failed.
func (macJanitor) clear(ctx context.Context, a accountLauncher, number int) error {
	name, id := accountName(number), firstUserID+number
	failed := a.kill(ctx, number)
	found, err := scheduled(name, id)
	failed = errors.Join(failed, err)
	// Any user can send mail to another, so the clear deletes the mailbox but the check does not count it.
	for _, path := range slices.Concat(found, launchdLeft(id), []string{filepath.Join(mailRoot, name)}) {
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
	return isLeftover(err) || errors.As(err, &put)
}

// leftovers says what of a user is still on this Mac: a process, a job, a System V object it made, a
// mount, a file in the places open to every user, or an entry that lets it into SAM's folders. A number
// with any of it goes to no new chat.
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
	if found = append(found, launchdLeft(id)...); len(found) > 0 {
		return leftover{fmt.Sprintf("jobs of %s are still there, such as %q", name, found[0])}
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
			return leftover{fmt.Sprintf("%s may still open %s", name, path)}
		}
	}
	if !withFiles {
		return nil
	}
	return sharedLeft(ctx, strconv.Itoa(id))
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
// A number with something left is retired; one that is not clear for another reason waits for its
// next try. Either way the chat tries the next number.
func (a accountLauncher) claimCleared(slotDir string) (int, error) {
	var failed error
	tried := map[int]bool{}
	for range claimAttempts {
		number, err := a.claim(slotDir, tried)
		if err != nil {
			return 0, errors.Join(failed, err)
		}
		tried[number] = true
		if err = a.checkClaimed(slotDir, number); err == nil {
			return number, nil
		}
		failed = errors.Join(failed, err)
		if exists(slotDir) {
			break // a number that could not be retired keeps the link
		}
	}
	return 0, fmt.Errorf("this Mac could not clear an account for the workspace: %w", failed)
}

// checkClaimed clears and checks a number that claim just gave to slotDir. claim's note says the check
// is under way, so that a service that stops in the middle checks again before the chat starts
// (Prepare).
// When the check fails the link goes, unless the number could not be retired: then it stays taken.
func (a accountLauncher) checkClaimed(slotDir string, number int) error {
	ctx, cancel := context.WithTimeout(context.Background(), containerRemoveTimeout)
	err := a.clearForNew(ctx, number)
	cancel()
	now := time.Now()
	switch {
	case isLeftover(err):
		if retireErr := a.layout.retire(number, err, now); retireErr != nil {
			return errors.Join(err, retireErr) // the link keeps the number
		}
	default:
		// Clear: the number's waiting note goes. Not clear: it waits for its next try.
		err = a.layout.settle(number, err, now)
	}
	if removeErr := os.Remove(a.layout.checking(number)); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
		err = errors.Join(err, removeErr) // the note would check again, and wipe a chat that runs
	}
	if err != nil {
		return errors.Join(err, a.layout.unclaim(slotDir))
	}
	return nil
}

// clearForNew clears what a number's user may have left since its last chat ended.
func (a accountLauncher) clearForNew(ctx context.Context, number int) error {
	return decide(ctx, a, number, errors.Join(janitor.clear(ctx, a, number), a.clearAccount(ctx, number)), true)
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
