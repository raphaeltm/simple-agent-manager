package machine

// What a chat could leave waiting to run after it ends: jobs for cron and at, launchd's records of
// its user, and the Mac's shared memory. A chat has no sandbox, so it can ask for all of these. The
// next chat with the number must find none of it, and a number that cannot be cleared goes to no other
// chat.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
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
	// schedulesMu keeps two chats from writing the deny lists at once.
	schedulesMu sync.Mutex
)

// janitor clears and checks what a user can leave outside its folder; tests replace it.
var janitor accountJanitor = macJanitor{}

type accountJanitor interface {
	clear(ctx context.Context, number int) error
	leftovers(ctx context.Context, a accountLauncher, number int) error
}

type macJanitor struct{}

// scrubTimeout bounds the check of a number before a new chat gets it.
const scrubTimeout = 2 * time.Minute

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
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	data := make([]byte, info.Size())
	if _, err := file.Read(data); err != nil && info.Size() > 0 {
		return nil, err
	}
	return strings.Fields(string(data)), nil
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
	for _, kind := range []string{"disabled", "loginitems"} {
		path := filepath.Join(launchdRecords, kind+"."+strconv.Itoa(id)+".plist")
		if _, err := os.Lstat(path); err == nil {
			found = append(found, path)
		}
	}
	return found
}

// ipcObject is a message queue (q), shared memory segment (m) or semaphore set (s) of System V.
type ipcObject struct {
	kind, id string
}

// ipcOwnedBy reads ipcs -a and lists what the user owns or made. Columns: T ID KEY MODE OWNER GROUP
// CREATOR, then more. ipcs prints a user's name, or its id if it has none.
func ipcOwnedBy(listing string, number int) []ipcObject {
	name, id := accountName(number), strconv.Itoa(firstUserID+number)
	var owned []ipcObject
	for line := range strings.Lines(listing) {
		fields := strings.Fields(line)
		if len(fields) < 7 || (fields[0] != "q" && fields[0] != "m" && fields[0] != "s") {
			continue
		}
		if slices.Contains([]string{name, id}, fields[4]) || slices.Contains([]string{name, id}, fields[6]) {
			owned = append(owned, ipcObject{fields[0], fields[1]})
		}
	}
	return owned
}

// clear deletes the user's jobs for cron and at, launchd's records of it and its System V objects.
// kill ended the user first, so nothing makes new ones.
func (macJanitor) clear(ctx context.Context, number int) error {
	found, err := scheduled(accountName(number), firstUserID+number)
	if err != nil {
		return err
	}
	var failed error
	for _, path := range append(found, launchdLeft(firstUserID+number)...) {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			failed = errors.Join(failed, err)
		}
	}
	listing, err := output(ctx, "/usr/bin/ipcs", "-a")
	if err != nil {
		return errors.Join(failed, err)
	}
	for _, object := range ipcOwnedBy(listing, number) {
		failed = errors.Join(failed, command(ctx, "/usr/bin/ipcrm", "-"+object.kind, object.id))
	}
	return failed
}

// leftovers says what of a user is still on this Mac: a process, a job, a System V object, a file in the
// places open to every user, or an entry that lets it into SAM's folders. A number with any of it
// goes to no new chat.
func (macJanitor) leftovers(ctx context.Context, a accountLauncher, number int) error {
	id := strconv.Itoa(firstUserID + number)
	_, err := output(ctx, "/usr/bin/pgrep", "-U", id)
	var ended *exec.ExitError
	if !errors.As(err, &ended) || ended.ExitCode() != 1 {
		return fmt.Errorf("processes of %s are still running: %w", accountName(number), err)
	}
	found, err := scheduled(accountName(number), firstUserID+number)
	if err != nil {
		return err
	}
	if found = append(found, launchdLeft(firstUserID+number)...); len(found) > 0 {
		return fmt.Errorf("jobs of %s are still there, such as %s", accountName(number), found[0])
	}
	listing, err := output(ctx, "/usr/bin/ipcs", "-a")
	if err != nil {
		return err
	}
	if owned := ipcOwnedBy(listing, number); len(owned) > 0 {
		return fmt.Errorf("%s still has shared memory, a message queue or semaphores (%s %s)", accountName(number), owned[0].kind, owned[0].id)
	}
	for _, path := range []string{a.layout.Chats(), a.layout.BrokerSocket()} {
		users, err := a.access().entries.List(ctx, path)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if slices.Contains(users, accountName(number)) {
			return fmt.Errorf("%s may still open %s", accountName(number), path)
		}
	}
	return sharedLeft(ctx, id)
}

// sharedLeft says whether the user still has a file in the places open to every user. The user's own
// folder in /var/folders is the one macOS keeps.
func sharedLeft(ctx context.Context, id string) error {
	args := slices.Concat([]string{"-P", "-x"}, sharedFolders, []string{"-mindepth", "2", "-uid", id, "!", "-path", "/private/var/db/mds/messages/*", "!", "-type", "d", "-print", "-quit"})
	left, err := exec.CommandContext(ctx, "/usr/bin/find", args...).Output()
	var ended *exec.ExitError
	if errors.As(err, &ended) && ctx.Err() == nil {
		err = nil
	}
	if err != nil {
		return err
	}
	if first, _, _ := strings.Cut(strings.TrimSpace(string(left)), "\n"); first != "" {
		return fmt.Errorf("files of the workspace are still there, such as %s", first)
	}
	return nil
}

// A number whose user is not clear yet stays taken by its chat's link, and a note says since when
// (clearing). A release that SAM asks for again, and that ends with the user clear, frees the number.
// One that is still not clear clearRetireAfter after the first try retires the number (retired). So
// does one that the check before a new chat finds not clear. A retired number goes to no chat again;
// only an uninstall, which deletes the notes with everything else, brings it back.
const (
	defaultClearRetireAfter = time.Hour
	// SAM asks again for a deletion that failed for up to a day (WORKSPACE_DELETION_MAX_RESIDENCE_MS).
	maxClearRetireAfter = 24 * time.Hour
	clearRetireAfterEnv = "SAM_ACCOUNT_CLEAR_RETIRE_AFTER"
)

var clearRetireAfter = retireAfterSetting(os.Getenv(clearRetireAfterEnv))

// retireAfterSetting reads the setting, and keeps the default for a value that is not a duration
// between a second and a day.
func retireAfterSetting(value string) time.Duration {
	if value == "" {
		return defaultClearRetireAfter
	}
	parsed, err := time.ParseDuration(value)
	if err != nil || parsed < time.Second || parsed > maxClearRetireAfter {
		slog.Warn("machine: ignoring an account clearing setting", "name", clearRetireAfterEnv, "value", value, "default", defaultClearRetireAfter)
		return defaultClearRetireAfter
	}
	return parsed
}

// accountNote is what SAM writes down about a number that is not clear.
type accountNote struct {
	Since  time.Time `json:"since"`
	Reason string    `json:"reason"`
}

func (l Layout) clearing(number int) string {
	return filepath.Join(l.State(), "clearing", strconv.Itoa(number))
}

func (l Layout) retired(number int) string {
	return filepath.Join(l.State(), "retired", strconv.Itoa(number))
}

func (l Layout) isRetired(number int) bool { return exists(l.retired(number)) }

func readNote(path string) (accountNote, bool) {
	var note accountNote
	data, err := os.ReadFile(path)
	return note, err == nil && json.Unmarshal(data, &note) == nil && !note.Since.IsZero()
}

func writeNote(path string, note accountNote) error {
	data, err := json.Marshal(note)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	return os.WriteFile(path, append(data, '\n'), 0o600)
}

// settle records how the release of a number went. While the user is not clear the number stays the
// chat's, and SAM asks again; past the bound it is retired, and the chat may go.
func (l Layout) settle(number int, failed error, now time.Time) error {
	pending := l.clearing(number)
	if failed == nil {
		if err := os.Remove(pending); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	}
	note, ok := readNote(pending)
	if !ok {
		note.Since = now
	}
	note.Reason = failed.Error()
	if now.Sub(note.Since) >= clearRetireAfter {
		return l.retire(number, fmt.Errorf("not clear since %s: %w", note.Since.UTC().Format(time.RFC3339), failed), now)
	}
	slog.Warn("machine: a workspace account is not clear yet, and its number stays taken", "user", accountName(number), "since", note.Since, "error", failed)
	return errors.Join(failed, writeNote(pending, note))
}

// retire takes a number out of use for good, and says why in the service's log and in the note.
func (l Layout) retire(number int, why error, now time.Time) error {
	slog.Error("machine: a workspace account could not be cleared and goes to no other workspace", "user", accountName(number), "error", why)
	if err := writeNote(l.retired(number), accountNote{Since: now, Reason: why.Error()}); err != nil {
		return errors.Join(why, err)
	}
	if err := os.Remove(l.clearing(number)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// accountNotes lists the numbers that are not clear, and those retired, in order.
func (l Layout) accountNotes() (clearing, retired map[int]accountNote) {
	read := func(folder string) map[int]accountNote {
		notes := map[int]accountNote{}
		entries, _ := os.ReadDir(folder)
		for _, entry := range entries {
			number, err := strconv.Atoi(entry.Name())
			if err != nil {
				continue
			}
			note, _ := readNote(filepath.Join(folder, entry.Name()))
			notes[number] = note
		}
		return notes
	}
	return read(filepath.Dir(l.clearing(0))), read(filepath.Dir(l.retired(0)))
}

// printAccounts is `machine accounts`: the numbers that wait for their users to be clear, and those
// retired.
func printAccounts(w io.Writer, l Layout) {
	clearing, retired := l.accountNotes()
	fmt.Fprintf(w, "%d numbers wait to be cleared, %d are retired\n", len(clearing), len(retired))
	for _, group := range []struct {
		state string
		notes map[int]accountNote
	}{{"clearing", clearing}, {"retired", retired}} {
		for _, number := range slices.Sorted(maps.Keys(group.notes)) {
			note := group.notes[number]
			fmt.Fprintf(w, "%s\t%s since %s\t%s\n", accountName(number), group.state, note.Since.UTC().Format(time.RFC3339), note.Reason)
		}
	}
}

// claimAttempts bounds how many numbers a new chat tries when earlier chats left some uncleared.
const claimAttempts = 3

// claimCleared gives a new chat a free number, and clears it once more before the chat has it: the
// last chat with the number was cleared when it ended, and this proves that nothing came back since.
// A number that is not clear is retired, and the chat tries the next one.
func (a accountLauncher) claimCleared(slotDir string) (int, error) {
	var failed error
	for range claimAttempts {
		number, err := a.claim(slotDir)
		if err != nil {
			return 0, err
		}
		ctx, cancel := context.WithTimeout(context.Background(), scrubTimeout)
		err = a.clearForNew(ctx, number)
		cancel()
		if err == nil {
			return number, nil
		}
		failed = errors.Join(failed, err, a.layout.retire(number, err, time.Now()))
		if err := a.layout.unclaim(slotDir); err != nil {
			return 0, errors.Join(failed, err)
		}
	}
	return 0, fmt.Errorf("this Mac could not clear an account for the workspace: %w", failed)
}

// clearForNew clears what a number's user may have left since its last chat ended.
func (a accountLauncher) clearForNew(ctx context.Context, number int) error {
	if err := a.clearAccount(ctx, number); err != nil { // ends the user first
		return err
	}
	if err := janitor.clear(ctx, number); err != nil {
		return err
	}
	return janitor.leftovers(ctx, a, number)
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
