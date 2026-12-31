package machine

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"time"
)

// A number whose user is not clear waits, and a note says why (clearing): the check found something
// (found), or it could not look or a step of the clear failed (could not look), with how many tries
// there were and when the last one was. Tries are spaced (retryAfter). A try that ends with the user
// clear frees the number. When every try for clearRetireAfter, on release or before a new chat, found
// something the user itself could have made (isLeftover), counted from the first that did, the number
// retires (retired). A retired number goes to no chat
// again, until an uninstall deletes the notes with everything else or the owner deletes its note.
const (
	defaultClearRetireAfter = time.Hour
	// SAM asks again for a deletion that failed for up to a day (WORKSPACE_DELETION_MAX_RESIDENCE_MS).
	maxClearRetireAfter = 24 * time.Hour
	clearRetireAfterEnv = "SAM_ACCOUNT_CLEAR_RETIRE_AFTER"

	// The first retry of a number waits clearRetryFirst, and each next one twice as long as the one
	// before, up to clearRetryMax.
	clearRetryFirst      = time.Minute
	defaultClearRetryMax = 30 * time.Minute
	clearRetryMaxEnv     = "SAM_ACCOUNT_CLEAR_RETRY_MAX"
	// The check of what a user left is bounded; one that runs out of time could not look.
	defaultAccountCheckTimeout = 2 * time.Minute
	accountCheckTimeoutEnv     = "SAM_ACCOUNT_CHECK_TIMEOUT"
	stateFound                 = "found"
	stateCouldNotLook          = "could not look"
)

var (
	clearRetireAfter = durationSetting(clearRetireAfterEnv, os.Getenv(clearRetireAfterEnv), defaultClearRetireAfter, time.Second)
	clearRetryMax    = durationSetting(clearRetryMaxEnv, os.Getenv(clearRetryMaxEnv), defaultClearRetryMax, clearRetryFirst)
	// A release and a check before a new chat each have containerRemoveTimeout in all, so a longer
	// bound would change nothing.
	accountCheckTimeout = min(durationSetting(accountCheckTimeoutEnv, os.Getenv(accountCheckTimeoutEnv), defaultAccountCheckTimeout, time.Second), containerRemoveTimeout)
)

// durationSetting reads a setting, and keeps the default for a value that is not a duration between
// least and a day.
func durationSetting(name, value string, fallback, least time.Duration) time.Duration {
	if value == "" {
		return fallback
	}
	parsed, err := time.ParseDuration(value)
	if err != nil || parsed < least || parsed > maxClearRetireAfter {
		slog.Warn("machine: ignoring an account clearing setting", "name", name, "value", value, "default", fallback)
		return fallback
	}
	return parsed
}

// accountNote is what SAM writes down about a number that is not clear, or retired.
type accountNote struct {
	Since    time.Time `json:"since"`
	Reason   string    `json:"reason"`
	State    string    `json:"state,omitempty"`
	Attempts int       `json:"attempts,omitempty"`
	LastTry  time.Time `json:"lastTry,omitzero"`
	// LeftSince: since when every try found something the account itself made (isLeftover). It starts
	// the bound that retires the number, so a held number does not retire on one sighting of a process
	// that was still exiting.
	LeftSince time.Time `json:"leftSince,omitzero"`
	// RanAgain: the chat ran again on the number since the note was written (it woke), so what it runs
	// now is ended before the next try is due (endWhatRuns).
	RanAgain bool `json:"ranAgain,omitempty"`
	// Soon: the walk for the user's files got further in the last try, which does not count as a try
	// that failed, and the next one comes after sweepRetryPause.
	Soon bool `json:"soon,omitempty"`
}

// retryAfter is how long a number waits after its attempts-th try.
func retryAfter(attempts int) time.Duration {
	wait := clearRetryFirst
	for range max(attempts-1, 0) {
		if wait *= 2; wait >= clearRetryMax {
			return clearRetryMax
		}
	}
	return min(wait, clearRetryMax)
}

// nextTry is when a number may be tried again.
func (n accountNote) nextTry() time.Time {
	if n.Soon {
		return n.LastTry.Add(sweepRetryPause)
	}
	return n.LastTry.Add(retryAfter(n.Attempts))
}

// waiting says whether a number must not be tried before its next try is due. A note that is there
// but cannot be read counts as due later.
func (l Layout) waiting(number int, now time.Time) (accountNote, bool) {
	path := l.clearing(number)
	note, ok := readNote(path)
	if !ok {
		_, err := os.Lstat(path)
		return note, !errors.Is(err, os.ErrNotExist)
	}
	return note, now.Before(note.nextTry())
}

// dueLongestUntried is the number with a waiting note whose next try is due and whose last try is the
// oldest, or -1. Numbers that chats have (taken) or that claim refuses for another reason are left out.
func (l Layout) dueLongestUntried(taken map[int]bool, refused func(int) bool, now time.Time) int {
	entries, err := os.ReadDir(filepath.Join(l.State(), "clearing"))
	if err != nil {
		return -1
	}
	pick, oldest := -1, time.Time{}
	for _, entry := range entries {
		number, err := strconv.Atoi(entry.Name())
		if err != nil || number < 0 || number >= accountLimit || taken[number] {
			continue
		}
		note, waiting := l.waiting(number, now)
		if waiting || refused(number) {
			continue
		}
		if pick < 0 || note.LastTry.Before(oldest) || (note.LastTry.Equal(oldest) && number < pick) {
			pick, oldest = number, note.LastTry
		}
	}
	return pick
}

// ranAgain restarts the count of tries that found what the account made, for a chat that runs again
// on its number (LeftSince), and marks that it runs again (RanAgain).
func (l Layout) ranAgain(number int) {
	note, ok := readNote(l.clearing(number))
	if !ok || (note.LeftSince.IsZero() && note.RanAgain) {
		return
	}
	note.LeftSince, note.RanAgain = time.Time{}, true
	if err := writeNote(l.clearing(number), note); err != nil {
		slog.Warn("machine: a workspace account's note is not updated after its workspace ran again", "user", accountName(number), "error", err)
	}
}

// noted says whether a number has a waiting note, due or not. One that cannot be looked at counts.
func (l Layout) noted(number int) bool {
	_, err := os.Lstat(l.clearing(number))
	return !errors.Is(err, os.ErrNotExist)
}

func (l Layout) clearing(number int) string {
	return filepath.Join(l.State(), "clearing", strconv.Itoa(number))
}

func (l Layout) retired(number int) string {
	return filepath.Join(l.State(), "retired", strconv.Itoa(number))
}

// checking is there while a number that a new chat claimed is being checked (checkClaimed).
func (l Layout) checking(number int) string {
	return filepath.Join(l.State(), "checking", strconv.Itoa(number))
}

// isRetired counts a note that cannot be looked at as there.
func (l Layout) isRetired(number int) bool {
	_, err := os.Lstat(l.retired(number))
	return !errors.Is(err, os.ErrNotExist)
}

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
	return writePrivate(path, append(data, '\n'))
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
	if l.isRetired(number) {
		// Retired already, such as while the chat slept: the number goes to no other chat, so this one
		// may go, as when it was retired.
		slog.Warn("machine: a retired workspace account is not clear, and the workspace goes", "user", accountName(number), "error", failed)
		files.drop(number)
		return nil
	}
	note, ok := readNote(pending)
	if !ok {
		note = accountNote{Since: now}
	}
	var walking sweepPending
	note.Reason, note.LastTry, note.Soon = failed.Error(), now, errors.As(failed, &walking) && walking.progress
	note.RanAgain = false // this try's release ended what ran
	if !note.Soon {
		note.Attempts++
	}
	if note.State = stateCouldNotLook; isFound(failed) {
		note.State = stateFound
	}
	// Only something found that the user itself made retires a number, and only once every try for
	// clearRetireAfter found such a thing. A check that could not look proves nothing, and the number
	// waits for the next try however long that takes: a chat that slows the check down, such as with a
	// great many files, must not take numbers away for good.
	if !isLeftover(failed) {
		note.LeftSince = time.Time{}
	} else if note.LeftSince.IsZero() {
		note.LeftSince = now
	}
	if isLeftover(failed) && now.Sub(note.LeftSince) >= clearRetireAfter {
		return l.retire(number, fmt.Errorf("not clear since %s, and what the account made found at every try since %s: %w",
			note.Since.UTC().Format(time.RFC3339), note.LeftSince.UTC().Format(time.RFC3339), failed), now)
	}
	slog.Warn("machine: a workspace account is not clear yet, and its number waits", "user", accountName(number), "state", note.State, "since", note.Since, "attempts", note.Attempts, "nextTry", note.nextTry(), "error", failed)
	return errors.Join(failed, notWritten(writeNote(pending, note)))
}

// noteNotWritten: SAM could not write down that a number is not clear, or retired.
type noteNotWritten struct{ error }

func (n noteNotWritten) Unwrap() error { return n.error }

func notWritten(err error) error {
	if err == nil {
		return nil
	}
	return noteNotWritten{err}
}

// retire takes a number out of use for good, and says why in the service's log and in the note. Its
// release waits for no walk any more: should its owner put it back in use, no walk still has it.
func (l Layout) retire(number int, why error, now time.Time) error {
	slog.Error("machine: a workspace account could not be cleared and goes to no other workspace", "user", accountName(number), "error", why)
	if err := writeNote(l.retired(number), accountNote{Since: now, Reason: why.Error()}); err != nil {
		return errors.Join(why, noteNotWritten{err})
	}
	files.drop(number)
	if err := os.Remove(l.clearing(number)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// accountNotes lists the numbers that are not clear, and those retired, in order.
func (l Layout) accountNotes() (clearing, retired map[int]accountNote, err error) {
	read := func(folder string) (map[int]accountNote, error) {
		notes := map[int]accountNote{}
		entries, err := os.ReadDir(folder)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		for _, entry := range entries {
			number, err := strconv.Atoi(entry.Name())
			if err != nil {
				continue
			}
			note, _ := readNote(filepath.Join(folder, entry.Name()))
			notes[number] = note
		}
		return notes, nil
	}
	clearing, clearingErr := read(filepath.Dir(l.clearing(0)))
	retired, retiredErr := read(filepath.Dir(l.retired(0)))
	return clearing, retired, errors.Join(clearingErr, retiredErr)
}

// printAccounts is `machine accounts`: the numbers that wait for their users to be clear, and those
// retired.
func printAccounts(w io.Writer, l Layout) error {
	clearing, retired, err := l.accountNotes()
	if err != nil {
		return fmt.Errorf("could not read the notes of the accounts (run it with sudo): %w", err)
	}
	found := 0
	for _, note := range clearing {
		if note.State == stateFound {
			found++
		}
	}
	at := func(t time.Time) string { return t.UTC().Format(time.RFC3339) }
	fmt.Fprintf(w, "%d numbers wait to be cleared (%d found something, %d could not look), %d are retired\n", len(clearing), found, len(clearing)-found, len(retired))
	for _, number := range slices.Sorted(maps.Keys(clearing)) {
		note := clearing[number]
		state := cmp.Or(note.State, stateCouldNotLook)
		fmt.Fprintf(w, "%s\twaiting, %s, since %s, %d tries, last %s, next %s\t%q\n", accountName(number), state, at(note.Since), note.Attempts, at(note.LastTry), at(note.nextTry()), note.Reason)
	}
	for _, number := range slices.Sorted(maps.Keys(retired)) {
		note := retired[number]
		fmt.Fprintf(w, "%s\tretired since %s\t%q\n", accountName(number), at(note.Since), note.Reason)
	}
	var walk sweepRecord
	if data, err := os.ReadFile(l.sweepRecord()); err == nil && json.Unmarshal(data, &walk) == nil {
		fmt.Fprintf(w, "last walk for files ended %s: %d places, %d entries, %d checks, %d removed, %d emptied, %d not removed, %d not looked into, %d skipped as kept from root by macOS, %d folders macOS keeps for their user left empty\n",
			at(walk.Ended), walk.Places, walk.Entries, walk.Checks, walk.Removed, walk.Emptied, walk.Stuck, walk.Blind, walk.Skipped, walk.Kept)
	}
	return nil
}

// noRoom is why a new chat cannot start when no number is free: it fails at once, and says how the
// numbers are used. Chats that run are not touched.
func (a accountLauncher) noRoom(linked int) error {
	clearing, retired, err := a.layout.accountNotes()
	if err != nil {
		slog.Warn("machine: could not read the notes of the accounts", "error", err)
	}
	return fmt.Errorf("this Mac has no room for another workspace: %d of its %d accounts belong to workspaces, %d wait to be cleared and %d are retired; `sudo /opt/sam/bin/vm-agent machine accounts` lists them, each waiting one with what holds it and what to do", linked, accountLimit, len(clearing), len(retired))
}
