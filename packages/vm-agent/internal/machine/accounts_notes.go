package machine

import (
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

// A number whose user is not clear yet stays taken by its chat's link, and a note says since when
// (clearing). A release that SAM asks for again, and that ends with the user clear, frees the number.
// One that still finds something left clearRetireAfter after the first try retires the number
// (retired). So does the check before a new chat when it finds something. A retired number goes to no chat again;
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
	note, ok := readNote(pending)
	if !ok {
		note.Since = now
	}
	note.Reason = failed.Error()
	// Only something found retires a number. A check that could not look proves nothing, and the
	// number waits for the next try however long that takes: a chat that slows the check down, such
	// as with a great many files, must not take numbers away for good.
	if now.Sub(note.Since) >= clearRetireAfter && isLeftover(failed) {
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
	return nil
}
