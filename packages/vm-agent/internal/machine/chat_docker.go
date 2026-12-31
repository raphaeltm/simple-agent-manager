package machine

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
)

// A machine's owner can give every chat a Docker of its own that runs as a user of its own, instead of
// the helper container (innerArgs). This file is about those users.
//
// A chat gets a block of user ids that no account and no other chat has. The first runs its Docker
// and is root in the chat's containers. An id n in a container is the n-th of the block on the machine,
// and the chat's agent, which stays in a container of the owner's Docker, runs as user 1000 of the
// same block. So both see the same owners on the chat's files.
//
// The first id of a block has an account on the machine only while the chat's Docker may run: systemd starts
// nothing for a user it does not know.
//
// Who owns a chat's folder says which block the chat has, or that it has none. The chat cannot change
// that to anything outside its block, and it stays with the files while the chat sleeps. So a chat
// keeps the kind of Docker it began with, whatever the owner chooses later.

const (
	// chatAccount holds the blocks in /etc/subuid and /etc/subgid, where every program that hands
	// out user ids looks. Nobody logs in as it, and nothing runs as it.
	chatAccount = "sam-chats"
	// chatUserPrefix and the number of its block are the account of one chat.
	chatUserPrefix = "sam-chat-"
	accountShell   = "/usr/sbin/nologin"
	// Another program may be changing the machine's accounts at that moment.
	accountAttempts = 5
	// chatIDCount is what one chat gets, as many as a container image can use.
	chatIDCount = 1 << 16
	// chatBlocks is more than the chats, also sleeping ones, that a machine keeps at a time.
	chatBlocks = 1 << 10
	// The usual tools hand out ids from 100000 upward, one user after the other.
	firstChatID = 1 << 28
	lastChatID  = 6 << 28
)

// The files that say which ids are taken. A test has its own.
var (
	subordinateIDs = []string{"/etc/subuid", "/etc/subgid"}
	accountIDs     = []string{"/etc/passwd", "/etc/group"}
)

// claiming keeps two chats from choosing the same block, and from changing the machine's accounts at
// the same time.
var claiming sync.Mutex

// chatDockerSetting exists while new chats get a Docker of their own.
func (l Layout) chatDockerSetting() string { return filepath.Join(l.State(), "chat-docker.on") }

// chatIDs returns the first id of the block that the owner of a chat's folder is in, or 0 if the chat has no
// block.
func chatIDs(dir string) (int, error) {
	owner, err := ownerOf(dir)
	if err != nil || owner < firstChatID {
		return 0, err
	}
	return owner - owner%chatIDCount, nil
}

// slotChatIDs is chatIDs of a workspace that may be gone.
func (l Layout) slotChatIDs(workspaceID string) (int, error) {
	first, err := chatIDs(l.SlotDir(workspaceID))
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	return first, err
}

func ownerOf(path string) (int, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return 0, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, fmt.Errorf("no owner known of %s", path)
	}
	return int(stat.Uid), nil
}

// claimChatIDs gives the chat that begins in dir a free block. It leaves a chat alone that began
// already.
func (l Layout) claimChatIDs(dir string) (int, error) {
	claiming.Lock()
	defer claiming.Unlock()
	owner, err := ownerOf(dir)
	if err != nil {
		return 0, err
	}
	if owner != 0 {
		return chatIDs(dir)
	}
	reserved, err := reservedChatIDs()
	if err != nil {
		return 0, err
	}
	if reserved == 0 {
		return 0, errors.New("no user ids are reserved for chats: switch their own Docker on again")
	}
	taken := map[int]bool{}
	folders, err := os.ReadDir(l.Slots())
	if err != nil {
		return 0, err
	}
	for _, folder := range folders {
		first, err := l.slotChatIDs(folder.Name())
		if err != nil {
			return 0, err
		}
		taken[first] = true
	}
	for first := reserved; first < reserved+chatBlocks*chatIDCount; first += chatIDCount {
		if taken[first] {
			continue
		}
		// What an earlier chat left running would belong to this one.
		if left, err := chatProcesses(first); err != nil || len(left) > 0 {
			if err != nil {
				return 0, err
			}
			continue
		}
		return first, os.Lchown(dir, first+slotUserID, first+slotUserID)
	}
	return 0, errors.New("this machine has no user ids left for another chat")
}

// reservedChatIDs returns the first of the ids reserved for chats, or 0 if there are none.
func reservedChatIDs() (int, error) {
	first := 0
	for i, file := range subordinateIDs {
		ranges, err := idRanges(file)
		if err != nil {
			return 0, err
		}
		found := 0
		for _, r := range ranges {
			if r.name == chatAccount && r.first >= firstChatID && r.first%chatIDCount == 0 && r.count == chatBlocks*chatIDCount {
				found = r.first
			}
		}
		if found == 0 || (i > 0 && found != first) {
			return 0, nil
		}
		first = found
	}
	return first, nil
}

type idRange struct {
	name         string
	first, count int
}

// idRanges reads a file with lines such as "someone:100000:65536".
func idRanges(file string) ([]idRange, error) {
	return readIDs(file, func(fields []string) (idRange, error) {
		if len(fields) != 3 {
			return idRange{}, errors.New("unexpected line")
		}
		first, firstErr := strconv.Atoi(fields[1])
		count, countErr := strconv.Atoi(fields[2])
		return idRange{fields[0], first, count}, errors.Join(firstErr, countErr)
	})
}

// takenIDs are all ids of accounts and all handed out to them.
func takenIDs() ([]idRange, error) {
	var all []idRange
	for _, file := range subordinateIDs {
		found, err := idRanges(file)
		if err != nil {
			return nil, err
		}
		all = append(all, found...)
	}
	for _, file := range accountIDs {
		found, err := accountRanges(file)
		if err != nil {
			return nil, err
		}
		all = append(all, found...)
	}
	return all, nil
}

// accountRanges reads a file with lines such as "someone:x:1000:...".
func accountRanges(file string) ([]idRange, error) {
	return readIDs(file, func(fields []string) (idRange, error) {
		if len(fields) < 3 {
			return idRange{}, errors.New("unexpected line")
		}
		id, err := strconv.Atoi(fields[2])
		return idRange{fields[0], id, 1}, err
	})
}

func readIDs(file string, parse func([]string) (idRange, error)) ([]idRange, error) {
	raw, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var found []idRange
	for line := range strings.Lines(string(raw)) {
		line = strings.TrimSpace(line)
		// "+" and "-" lines stand for accounts of a directory service.
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "+") || strings.HasPrefix(line, "-") {
			continue
		}
		r, err := parse(strings.Split(line, ":"))
		if err != nil {
			return nil, fmt.Errorf("%s: %q: %w", file, line, err)
		}
		found = append(found, r)
	}
	return found, nil
}

// freeChatIDs finds ids for chats that nobody on this machine has.
func freeChatIDs() (int, error) {
	taken, err := takenIDs()
	if err != nil {
		return 0, err
	}
	const size = chatBlocks * chatIDCount
search:
	for first := firstChatID; first+size <= lastChatID; first += size {
		for _, r := range taken {
			if r.first < first+size && first < r.first+r.count {
				continue search
			}
		}
		return first, nil
	}
	return 0, errors.New("this machine has no free range of user ids for chats")
}

// reserveChatIDs reserves ids for chats, if that did not happen yet.
func reserveChatIDs(ctx context.Context) error {
	if reserved, err := reservedChatIDs(); err != nil || reserved != 0 {
		return err
	}
	first, err := freeChatIDs()
	if err != nil {
		return err
	}
	// What an unfinished attempt left.
	if err := releaseChatIDs(ctx); err != nil {
		return err
	}
	if err := addAccount(ctx, chatAccount, "Reserves user ids for SAM chats", "--user-group"); err != nil {
		return err
	}
	ids := fmt.Sprintf("%d-%d", first, first+chatBlocks*chatIDCount-1)
	if err := command(ctx, "usermod", "--add-subuids", ids, "--add-subgids", ids, chatAccount); err != nil {
		return err
	}
	reserved, err := reservedChatIDs()
	if err == nil && reserved != first {
		err = errors.New("this machine did not reserve user ids for chats")
	}
	return err
}

// releaseChatIDs undoes reserveChatIDs. userdel also deletes the account's ranges.
func releaseChatIDs(ctx context.Context) error { return deleteAccount(ctx, chatAccount) }

func chatUser(first int) string { return chatUserPrefix + strconv.Itoa(first/chatIDCount) }

// addChatUser makes the account that a chat's Docker runs as, unless it is there.
func addChatUser(ctx context.Context, first int) error {
	claiming.Lock()
	defer claiming.Unlock()
	name := chatUser(first)
	user, group, err := accountID(name)
	if err != nil || (user == first && group == first) {
		return err
	}
	if user != 0 || group != 0 { // of an attempt that was cut off
		if err := deleteAccount(ctx, name); err != nil {
			return err
		}
	}
	id := strconv.Itoa(first)
	if err := retry(ctx, accountAttempts, func() error { return command(ctx, "groupadd", "--gid", id, name) }); err != nil {
		return err
	}
	return addAccount(ctx, name, "Docker of a SAM chat", "--uid", id, "--gid", name)
}

func deleteChatUser(ctx context.Context, first int) error {
	claiming.Lock()
	defer claiming.Unlock()
	return deleteAccount(ctx, chatUser(first))
}

// addAccount adds one that nobody can log in to. A system account gets no further user ids.
func addAccount(ctx context.Context, name, purpose string, more ...string) error {
	args := slices.Concat([]string{"--system", "--no-create-home", "--home-dir", "/nonexistent",
		"--shell", accountShell, "--comment", purpose}, more, []string{name})
	return retry(ctx, accountAttempts, func() error { return command(ctx, "useradd", args...) })
}

func deleteAccount(ctx context.Context, name string) error {
	return retry(ctx, accountAttempts, func() error {
		user, _, err := accountID(name)
		if err == nil && user != 0 {
			err = command(ctx, "userdel", name)
		}
		if err != nil {
			return err
		}
		// Most machines let userdel do that too.
		if _, group, err := accountID(name); err != nil || group == 0 {
			return err
		}
		return command(ctx, "groupdel", name)
	})
}

// accountID returns the ids of one of the accounts above, and of its group, or 0 for what does not exist.
func accountID(name string) (user, group int, err error) {
	found := [2]int{}
	for i, file := range accountIDs {
		accounts, err := accountRanges(file)
		if err != nil {
			return 0, 0, err
		}
		for _, account := range accounts {
			if account.name == name {
				found[i] = account.first
			}
		}
	}
	return found[0], found[1], nil
}

// chatProcesses lists the processes that run as any user of a block.
func chatProcesses(first int) ([]int, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	var found []int
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		// Not who owns the folder: that is root for a process that others may not look into.
		status, err := os.ReadFile(filepath.Join("/proc", entry.Name(), "status"))
		if err != nil {
			continue // it ended
		}
		lines := bufio.NewScanner(bytes.NewReader(status))
		for lines.Scan() {
			users, isUsers := strings.CutPrefix(lines.Text(), "Uid:")
			if !isUsers {
				continue
			}
			for _, field := range strings.Fields(users) {
				if id, err := strconv.Atoi(field); err == nil && id >= first && id < first+chatIDCount {
					found = append(found, pid)
					break
				}
			}
			break
		}
	}
	return found, nil
}
