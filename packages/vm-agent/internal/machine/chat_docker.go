package machine

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"

	"golang.org/x/sys/unix"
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
// Which block a chat has, or that it has none, is written on its folder (chatIDsAttribute). Only root of
// the machine can read or change that, and it stays with the files while the chat sleeps. So a chat
// keeps the kind of Docker it began with, whatever the owner chooses later. The folder's owner would
// not do: a SAM release from before this gives every folder to user 1000.

const (
	// chatAccount holds the blocks in /etc/subuid and /etc/subgid, where every program that hands
	// out user ids looks. Nobody logs in as it, and nothing runs as it.
	chatAccount = "sam-chats"
	// chatUserPrefix and the number of its block are the account of one chat.
	chatUserPrefix = "sam-chat-"
	accountShell   = "/usr/sbin/nologin"
	// Another program may be changing the machine's accounts at that moment.
	accountAttempts = 5
	// Chats that sleep keep their ids, and the machine's files keep the reserved ones. So the four numbers
	// below may never change.
	//
	// chatIDCount is what one chat gets, as many as a container image can use.
	chatIDCount = 1 << 16
	// chatBlocks is more than the chats, also sleeping ones, that a machine keeps at a time.
	chatBlocks = 1 << 10
	// The usual tools hand out ids from 100000 upward, one user after the other.
	firstChatID = 1 << 28
	lastChatID  = 6 << 28
)

// The files that say which ids are taken, and the attribute of a chat's folder. A test has its own.
var (
	chatIDsAttribute = "trusted.sam.chat-ids"
	subordinateIDs   = []string{"/etc/subuid", "/etc/subgid"}
	accountIDs       = []string{"/etc/passwd", "/etc/group"}
)

// chatIDsLock is for whoever gives out blocks, moves the files of a chat that may have one, or looks whether
// any is left: the service and the owner's command (chat_docker_switch.go) are different processes.
const chatIDsLock = "chat-ids.lock"

// claiming keeps two chats from changing the machine's accounts at the same time.
var claiming sync.Mutex

// chatDockerSetting exists while new chats get a Docker of their own.
func (l Layout) chatDockerSetting() string { return filepath.Join(l.State(), "chat-docker.on") }

// chatIDs returns the first id of the block of the chat with that folder, or 0 if the chat has no block.
func chatIDs(dir string) (int, error) {
	if runtime.GOOS != "linux" {
		return 0, nil // no other system has such chats
	}
	value := make([]byte, 32)
	size, err := unix.Lgetxattr(dir, chatIDsAttribute, value)
	if errors.Is(err, unix.ENODATA) || errors.Is(err, unix.ENOTSUP) {
		return 0, nil
	}
	if err != nil {
		return 0, &os.PathError{Op: "read the user ids of", Path: dir, Err: err}
	}
	first, err := strconv.Atoi(string(value[:size]))
	if err != nil || first < firstChatID || first >= lastChatID || first%chatIDCount != 0 {
		return 0, fmt.Errorf("%s names no user ids of a chat: %q", dir, value[:size])
	}
	return first, nil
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
// already. While it looks, no other chat gets a block and no chat's files move to another (moveSlotDir).
func (l Layout) claimChatIDs(dir string) (int, error) {
	numbering.Lock()
	defer numbering.Unlock()
	done, err := l.waitFor(chatIDsLock)
	if err != nil {
		return 0, err
	}
	defer done()
	owner, err := ownerOf(dir)
	if err != nil {
		return 0, err
	}
	if has, err := chatIDs(dir); err != nil || has != 0 || owner != 0 {
		return has, err
	}
	reserved, err := reservedChatIDs()
	if err != nil {
		return 0, err
	}
	if reserved == 0 {
		return 0, errors.New("no user ids are reserved for chats: switch their own Docker on again")
	}
	taken, err := l.blocksOfChats()
	if err != nil {
		return 0, err
	}
	// An account that is still there belongs to a chat that was not removed completely.
	accounts, err := chatUsers()
	if err != nil {
		return 0, err
	}
	for _, first := range accounts {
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
		if err := unix.Lsetxattr(dir, chatIDsAttribute, []byte(strconv.Itoa(first)), 0); err != nil {
			return 0, fmt.Errorf("this machine cannot keep on %s which user ids a chat has: %w", dir, err)
		}
		return first, os.Lchown(dir, first+slotUserID, first+slotUserID)
	}
	return 0, errors.New("this machine has no user ids left for another chat")
}

// blocksOfChats has the first id of every block that a chat on this machine has. The caller holds numbering.
func (l Layout) blocksOfChats() (map[int]bool, error) {
	folders, err := os.ReadDir(l.Slots())
	if err != nil {
		return nil, err
	}
	blocks := map[int]bool{}
	for _, folder := range folders {
		first, err := l.slotChatIDs(folder.Name())
		if err != nil {
			return nil, err
		}
		blocks[first] = true
	}
	return blocks, nil
}

// reservedChatIDs returns the first of the ids reserved for chats, or 0 if there are none.
func reservedChatIDs() (int, error) {
	first := 0
	for i, file := range subordinateIDs {
		ranges, err := idRanges(file, chatAccount+":")
		if err != nil {
			return 0, err
		}
		found := 0
		for _, r := range ranges {
			if r.first >= firstChatID && r.first%chatIDCount == 0 && r.count == chatBlocks*chatIDCount {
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

// idRanges reads a file with lines such as "someone:100000:65536", of names that begin with prefix.
func idRanges(file, prefix string) ([]idRange, error) {
	return readIDs(file, prefix, func(fields []string) (idRange, error) {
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
		found, err := idRanges(file, "")
		if err != nil {
			return nil, err
		}
		all = append(all, found...)
	}
	for _, file := range accountIDs {
		found, err := accountRanges(file, "")
		if err != nil {
			return nil, err
		}
		all = append(all, found...)
	}
	return all, nil
}

// accountRanges reads a file with lines such as "someone:x:1000:...", of names that begin with prefix.
func accountRanges(file, prefix string) ([]idRange, error) {
	return readIDs(file, prefix, func(fields []string) (idRange, error) {
		if len(fields) < 3 {
			return idRange{}, errors.New("unexpected line")
		}
		id, err := strconv.Atoi(fields[2])
		return idRange{fields[0], id, 1}, err
	})
}

// readIDs does not stop at a line that it cannot read if the line is not about prefix: a machine that
// never had chats with ids of their own must not depend on what others wrote there.
func readIDs(file, prefix string, parse func([]string) (idRange, error)) ([]idRange, error) {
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
		if line == "" || !strings.HasPrefix(line, prefix) || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "+") || strings.HasPrefix(line, "-") {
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

// reserveChatIDs reserves ids for chats, if that did not happen yet. A failure leaves nothing behind.
func reserveChatIDs(ctx context.Context) (err error) {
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
	defer func() {
		if err != nil {
			err = errors.Join(err, releaseChatIDs(context.WithoutCancel(ctx)))
		}
	}()
	if err := addAccount(ctx, chatAccount, "Reserves user ids for SAM chats", "--user-group"); err != nil {
		return err
	}
	ids := fmt.Sprintf("%d-%d", first, first+chatBlocks*chatIDCount-1)
	if err := command(ctx, "usermod", "--add-subuids", ids, "--add-subgids", ids, chatAccount); err != nil {
		return err
	}
	reserved, err := reservedChatIDs()
	if err == nil && reserved != first {
		return errors.New("this machine did not reserve user ids for chats")
	}
	return err
}

// releaseChatIDs undoes reserveChatIDs. userdel also deletes the account's ranges.
func releaseChatIDs(ctx context.Context) error { return deleteAccount(ctx, chatAccount) }

func chatUser(first int) string { return chatUserPrefix + strconv.Itoa(first/chatIDCount) }

// chatUsers lists the blocks that have an account now.
func chatUsers() ([]int, error) {
	accounts, err := accountRanges(accountIDs[0], chatUserPrefix)
	if err != nil {
		return nil, err
	}
	var found []int
	for _, account := range accounts {
		if account.first >= firstChatID && account.first%chatIDCount == 0 && account.name == chatUser(account.first) {
			found = append(found, account.first)
		}
	}
	return found, nil
}

// RunsWithChatIDs says whether this process is in the container of a chat with ids of its own. Such a
// chat does not start with less protection than it was given.
func RunsWithChatIDs() bool { return os.Getuid() >= firstChatID }

// checkChatIDs refuses a block that is not reserved any more: others may have it too.
func checkChatIDs(first int) error {
	if first == 0 {
		return nil
	}
	reserved, err := reservedChatIDs()
	if err != nil {
		return err
	}
	if reserved == 0 || first < reserved || first >= reserved+chatBlocks*chatIDCount {
		return fmt.Errorf("the user ids of this chat are not reserved on this machine any more: the entries of %q in /etc/subuid and /etc/subgid were changed", chatAccount)
	}
	// Somebody may have given the machine another source of accounts since.
	return onlyLocalAccounts()
}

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
		accounts, err := accountRanges(file, name+":")
		if err != nil {
			return 0, 0, err
		}
		for _, account := range accounts {
			found[i] = account.first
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
