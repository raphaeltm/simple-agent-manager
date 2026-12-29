package machine

// Who gets as far as the chats' folders and SAM's socket on a Mac.

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
)

const (
	aclEnter   = "search" // a chat passes through to its own folder, and cannot list the others
	aclConnect = "write"
	// aclLimit is how many entries macOS keeps for a file (KAUTH_ACL_MAX_ENTRIES).
	aclLimit = 128
)

// access lets the users of running chats into the folder of the chats and to the broker's socket, which
// are closed to everybody else on the Mac. macOS keeps an entry for each user there. A chat has its
// entries only while it runs, because their number is limited and a Mac can have far more chats that sleep.
//
// A group for all chats would not do: a process gets its groups when it starts, so a chat that goes on
// while SAM updates itself would be locked out.
type access struct {
	layout  Layout
	entries aclEntries
}

func (a accountLauncher) access() access { return access{a.layout, accessLists} }

// accessLists are the lists of this Mac; tests replace them.
var accessLists aclEntries = macEntries{}

// aclEntries reads and changes who has an entry on a file or folder.
type aclEntries interface {
	List(ctx context.Context, path string) (users []string, err error)
	Add(ctx context.Context, path, user, rights string) error
	Remove(ctx context.Context, path, user string) error
}

// locked keeps the service and the owner's commands from changing the entries at the same time: macOS
// replaces the whole list, so one of two changes would be lost.
func (a access) locked(work func() error) error {
	// An installation that was removed halfway can be without it.
	if err := os.MkdirAll(a.layout.State(), 0o700); err != nil {
		return err
	}
	lock, err := os.OpenFile(filepath.Join(a.layout.State(), "access.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	return work()
}

// add is for the holder of the lock. The same entry again would be a second one.
func (a access) add(ctx context.Context, path, user, rights string) error {
	users, err := a.entries.List(ctx, path)
	if err != nil || slices.Contains(users, user) {
		return err
	}
	if len(users) >= aclLimit {
		return fmt.Errorf("this Mac already runs as many workspaces at once as macOS lets SAM keep apart (%d)", aclLimit)
	}
	return a.entries.Add(ctx, path, user, rights)
}

// remove is for the holder of the lock, and proves that the entry is gone.
func (a access) remove(ctx context.Context, path, user string) error {
	users, err := a.entries.List(ctx, path)
	if err != nil || !slices.Contains(users, user) {
		return unlessAbsent(err)
	}
	if err := a.entries.Remove(ctx, path, user); err != nil {
		return unlessAbsent(err)
	}
	if users, err = a.entries.List(ctx, path); err == nil && slices.Contains(users, user) {
		return fmt.Errorf("%s can still use %s", user, path)
	}
	return unlessAbsent(err)
}

// admit lets a chat in that is about to start, or says why it cannot. Without a socket SAM's service is
// not that far yet, and openSocket follows.
func (a access) admit(ctx context.Context, number int) error {
	return a.locked(func() error {
		user := accountName(number)
		if err := a.add(ctx, a.layout.Chats(), user, aclEnter); err != nil {
			return err
		}
		return unlessAbsent(a.add(ctx, a.layout.BrokerSocket(), user, aclConnect))
	})
}

// dismiss takes the entries of a user that no longer runs anything.
func (a access) dismiss(ctx context.Context, number int) error {
	return a.locked(func() error {
		return errors.Join(a.remove(ctx, a.layout.BrokerSocket(), accountName(number)),
			a.remove(ctx, a.layout.Chats(), accountName(number)))
	})
}

// close closes the folder of the chats to everybody without an entry. Earlier versions of SAM had it
// open, so chats that run already get theirs first.
func (a access) close(ctx context.Context, running []int) error {
	return a.locked(func() error {
		if err := os.MkdirAll(a.layout.Chats(), 0o700); err != nil {
			return err
		}
		for _, number := range running {
			if err := a.add(ctx, a.layout.Chats(), accountName(number), aclEnter); err != nil {
				slog.Error("machine: a running workspace is locked out of its folder for now", "user", accountName(number), "error", err)
			}
		}
		return os.Chmod(a.layout.Chats(), 0o700)
	})
}

// openSocket opens the socket that the service just made to the chats that still run. It is a new one
// every time the service starts. What a service that ended halfway left to other chats goes first.
func (a access) openSocket(ctx context.Context, running []int) error {
	return a.locked(func() error {
		if err := os.Chmod(a.layout.BrokerSocket(), 0o600); err != nil {
			return err
		}
		users, err := a.entries.List(ctx, a.layout.Chats())
		if err := unlessAbsent(err); err != nil {
			return err
		}
		for _, user := range users {
			if number, ok := chatNumber(user); ok && !slices.Contains(running, number) {
				if err := a.remove(ctx, a.layout.Chats(), user); err != nil {
					slog.Error("machine: a workspace that ended can still enter the workspaces' folder", "user", user, "error", err)
				}
			}
		}
		for _, number := range running {
			// The folder once more, in case that failed before (close).
			if err := errors.Join(a.add(ctx, a.layout.Chats(), accountName(number), aclEnter),
				a.add(ctx, a.layout.BrokerSocket(), accountName(number), aclConnect)); err != nil {
				slog.Error("machine: a running workspace cannot reach its folder or SAM until this service or the workspace starts again", "user", accountName(number), "error", err)
			}
		}
		return nil
	})
}

// chatNumber is the number of a chat's user. SAM has users for other things too, such as Docker.
func chatNumber(user string) (int, bool) {
	match := accountPattern.FindStringSubmatch(user)
	if match == nil {
		return 0, false
	}
	number, err := strconv.Atoi(match[1])
	return number, err == nil && number < accountLimit
}

// openBroker opens the broker's socket to the chats that run.
func (a accountLauncher) openBroker(ctx context.Context) error {
	running, err := a.running(ctx)
	if err != nil {
		return err
	}
	return a.access().openSocket(ctx, running)
}

// closeChats closes the folder of the chats, except to those that run.
func (a accountLauncher) closeChats(ctx context.Context) error {
	running, err := a.running(ctx)
	if err != nil {
		return err
	}
	return a.access().close(ctx, running)
}

// processOwners lists the user ids of all processes of this Mac; tests replace it.
var processOwners = func(ctx context.Context) (string, error) {
	return output(ctx, "/bin/ps", "-axo", "uid=")
}

// running are the numbers of the chats that have a process. It does not ask which chats there are, so
// a slot that cannot be read keeps no other chat out. A retired number that no chat holds is no chat's
// any more, even if a process of its user survived: its Remove is over, and nothing would take its
// entries away again. One whose chat sleeps keeps it, for the chat that wakes.
func (a accountLauncher) running(ctx context.Context) ([]int, error) {
	processes, err := processOwners(ctx)
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(runningNumbers(processes), func(number int) bool {
		return foreign(number) || (a.layout.isRetired(number) && !a.holds(number))
	}), nil
}

// holds says whether a chat has the number. One that cannot be told holds none.
func (a accountLauncher) holds(number int) bool {
	numbering.Lock()
	defer numbering.Unlock()
	taken, err := a.taken()
	return err == nil && taken[number]
}

func runningNumbers(processes string) []int {
	var running []int
	for _, id := range strings.Fields(processes) {
		if user, err := strconv.Atoi(id); err == nil && user >= firstUserID && user < firstUserID+accountLimit {
			running = append(running, user-firstUserID)
		}
	}
	slices.Sort(running)
	return slices.Compact(running)
}

// macEntries are the access control lists of macOS.
type macEntries struct{}

func (m macEntries) List(ctx context.Context, path string) ([]string, error) {
	entries, err := m.read(ctx, path)
	var users []string
	for _, entry := range entries {
		users = append(users, entry.user)
	}
	return users, err
}

func (macEntries) read(ctx context.Context, path string) ([]aclEntry, error) {
	if _, err := os.Lstat(path); err != nil {
		return nil, err // ls would not say that it is only absent
	}
	listing, err := output(ctx, "/bin/ls", "-lde", path)
	if err != nil {
		return nil, err
	}
	return allowedUsers(listing), nil
}

func (macEntries) Add(ctx context.Context, path, user, rights string) error {
	return changeEntry(ctx, path, "+a", "user:"+user+" allow "+rights)
}

// Remove goes by the place in the list, so that it also finds an entry with the rights of another
// version of SAM. From the end, because the places after it change.
func (m macEntries) Remove(ctx context.Context, path, user string) error {
	entries, err := m.read(ctx, path)
	if err != nil {
		return err
	}
	for _, entry := range slices.Backward(entries) {
		if entry.user == user {
			if err := changeEntry(ctx, path, "-a#", entry.place); err != nil {
				return err
			}
		}
	}
	return nil
}

func changeEntry(ctx context.Context, path string, change ...string) error {
	if err := command(ctx, "/bin/chmod", append(change, path)...); err != nil {
		if _, gone := os.Lstat(path); errors.Is(gone, fs.ErrNotExist) {
			return gone
		}
		return fmt.Errorf("change who may use %s: %w", path, err)
	}
	return nil
}

type aclEntry struct{ place, user string }

// allowedEntry is a line of `ls -e`, such as " 0: user:_samws3 allow search".
var allowedEntry = regexp.MustCompile(`(?m)^ *(\d+): user:(\S+) (?:inherited )?allow `)

func allowedUsers(listing string) []aclEntry {
	var entries []aclEntry
	for _, match := range allowedEntry.FindAllStringSubmatch(listing, -1) {
		entries = append(entries, aclEntry{place: match[1], user: match[2]})
	}
	return entries
}
