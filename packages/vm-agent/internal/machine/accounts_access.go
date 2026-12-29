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

func (a accountLauncher) access() access { return access{a.layout, macEntries{}} }

// aclEntries reads and changes who has an entry on a file or folder.
type aclEntries interface {
	List(ctx context.Context, path string) (users []string, err error)
	Add(ctx context.Context, path, user, rights string) error
	Remove(ctx context.Context, path, user, rights string) error
}

// locked keeps the service and the owner's commands from changing the entries at the same time: macOS
// replaces the whole list, so one of two changes would be lost.
func (a access) locked(work func() error) error {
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
func (a access) remove(ctx context.Context, path, user, rights string) error {
	users, err := a.entries.List(ctx, path)
	if err != nil || !slices.Contains(users, user) {
		return unlessAbsent(err)
	}
	if err := a.entries.Remove(ctx, path, user, rights); err != nil {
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

// dismiss takes the entries of a chat that no longer runs.
func (a access) dismiss(ctx context.Context, number int) error {
	return a.locked(func() error {
		return errors.Join(a.remove(ctx, a.layout.BrokerSocket(), accountName(number), aclConnect),
			a.remove(ctx, a.layout.Chats(), accountName(number), aclEnter))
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
				slog.Error("machine: a running workspace is locked out until it starts again", "user", accountName(number), "error", err)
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
				if err := a.remove(ctx, a.layout.Chats(), user, aclEnter); err != nil {
					slog.Error("machine: a workspace that ended can still enter the workspaces' folder", "user", user, "error", err)
				}
			}
		}
		for _, number := range running {
			if err := a.add(ctx, a.layout.BrokerSocket(), accountName(number), aclConnect); err != nil {
				slog.Error("machine: a running workspace cannot reach SAM until it starts again", "user", accountName(number), "error", err)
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

// running are the numbers of the chats that have a process.
func (a accountLauncher) running(ctx context.Context) ([]int, error) {
	numbering.Lock()
	taken, err := a.taken()
	numbering.Unlock()
	if err != nil || len(taken) == 0 {
		return nil, unlessAbsent(err)
	}
	processes, err := output(ctx, "/bin/ps", "-axo", "uid=")
	if err != nil {
		return nil, err
	}
	return runningNumbers(taken, processes), nil
}

func runningNumbers(taken map[int]bool, processes string) []int {
	users := strings.Fields(processes)
	var running []int
	for number := range taken {
		if slices.Contains(users, strconv.Itoa(firstUserID+number)) {
			running = append(running, number)
		}
	}
	slices.Sort(running)
	return running
}

// macEntries are the access control lists of macOS.
type macEntries struct{}

func (macEntries) List(ctx context.Context, path string) ([]string, error) {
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
	return changeEntry(ctx, "+a", path, user, rights)
}

func (macEntries) Remove(ctx context.Context, path, user, rights string) error {
	return changeEntry(ctx, "-a", path, user, rights)
}

func changeEntry(ctx context.Context, change, path, user, rights string) error {
	if err := command(ctx, "/bin/chmod", change, "user:"+user+" allow "+rights, path); err != nil {
		if _, gone := os.Lstat(path); errors.Is(gone, fs.ErrNotExist) {
			return gone
		}
		return fmt.Errorf("change who may use %s: %w", path, err)
	}
	return nil
}

// allowedEntry is a line of `ls -e`, such as " 0: user:_samws3 allow search".
var allowedEntry = regexp.MustCompile(`(?m)^ *\d+: user:(\S+) (?:inherited )?allow `)

func allowedUsers(listing string) []string {
	var users []string
	for _, match := range allowedEntry.FindAllStringSubmatch(listing, -1) {
		users = append(users, match[1])
	}
	return users
}
