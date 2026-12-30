package machine

// Folders the walk could not open that it may leave out.

import (
	"errors"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

// protectedFromSweep says whether a folder the walk could not open is one macOS keeps from every
// program that is not its own, root included (its system folders, data vaults and sandboxes), that no
// chat's user can write in either. That holds when macOS does not even let root look at the folder,
// which it does to every program without Apple's permission, or when the folder's owner, group and
// mode keep every chat's user out. On the test Mac (macOS 27.3) the service, without Full Disk Access,
// was refused 367 folders of the data volume, such as the owner's Documents and Mail; five of them are
// open to everybody by their mode, and a chat's user was refused each of those five as well. The folders macOS keeps for a chat's user in /private/var/folders are the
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

// protectedIn is protectedFromSweep for the chat folders under chats, and also leaves out a folder in
// the Library of a chat's home that macOS keeps even from root, as Apple's developer tools make them
// (vacate leaves them too, onlyGuardedLeft). Unlike the others, the chat's own user can write there,
// so this holds only while nobody else can get to it: the folder, and each one from the chat's folder
// down to it, is the chat's own and closed to everybody else. Otherwise the numbers wait, with the
// folder named.
func protectedIn(chats string) func(path string, st *unix.Stat_t, err error) bool {
	return func(path string, st *unix.Stat_t, err error) bool {
		return protectedFromSweep(path, st, err) || (errors.Is(err, syscall.EPERM) && st != nil && inClosedLibrary(chats, path, st))
	}
}

// inClosedLibrary says whether path is chats/N/home/Library or a folder below it that, like every
// folder on its way from chats/N, belongs to N's user and lets nobody else in. (The Library itself
// counts for the files macOS guards right in it.)
func inClosedLibrary(chats, path string, st *unix.Stat_t) bool {
	sep := string(filepath.Separator)
	rest, ok := strings.CutPrefix(strings.TrimPrefix(path, dataVolume), chats+sep)
	parts := strings.Split(rest, sep)
	if !ok || len(parts) < 3 || parts[1] != "home" || parts[2] != "Library" {
		return false
	}
	number, err := strconv.Atoi(parts[0])
	if err != nil || number < 0 || number >= accountLimit || strconv.Itoa(number) != parts[0] {
		return false
	}
	owner := sweepUserOf(number)
	closed := func(st *unix.Stat_t) bool { return isDir(st) && st.Uid == owner && uint32(st.Mode)&0o077 == 0 }
	if !closed(st) {
		return false
	}
	folder := strings.TrimSuffix(path, sep+rest)
	for _, name := range parts[:len(parts)-1] {
		folder = filepath.Join(folder, name)
		var on unix.Stat_t
		if unix.Lstat(folder, &on) != nil || !closed(&on) {
			return false
		}
	}
	return true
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
