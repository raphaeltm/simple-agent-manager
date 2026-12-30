package machine

import (
	"errors"
	"os"
)

// processInfo is what the kernel says of one process.
type processInfo struct {
	pid               int
	started           int64  // microseconds
	zombie            bool   // ended, waiting for its parent; it runs nothing
	ruid, euid, svuid int    // real, effective and saved user ID
	command           string // the kernel's short name of its program, for the log only
}

// process is one that runs as a user, and when it started. Its command is for the log only: a
// process names itself, so nothing is decided by it.
type process struct {
	pid     int
	started int64
	command string
}

// runsAs matches all three user IDs. launchd (1) and the kernel (0) are never a chat's, nor is a
// process whose real and saved IDs are root's: only root makes that, such as a daemon of the Mac that
// borrows the user's ID for a while.
func (p processInfo) runsAs(uid int) bool {
	if p.zombie || p.pid <= 1 || (p.ruid == 0 && p.svuid == 0) {
		return false
	}
	return p.ruid == uid || p.euid == uid || p.svuid == uid
}

// stillTheSame says whether a process read again is the one that was listed: a process ID can be
// given to a new process once the old one has gone.
func stillTheSame(listed process, now processInfo, uid int) bool {
	return now.pid == listed.pid && now.started == listed.started && now.runsAs(uid)
}

var errIncompleteProcessList = errors.New("the kernel's list of processes does not hold this program")

// complete refuses a list that does not hold the program that reads it, such as an empty one: it
// cannot be all of them.
func complete(all []processInfo) ([]processInfo, error) {
	self := os.Getpid()
	for _, p := range all {
		if p.pid == self {
			return all, nil
		}
	}
	return nil, errIncompleteProcessList
}

// kernelProcesses reads the kernel's list of every process; tests replace it.
var kernelProcesses = readProcesses

func processesOf(uid int) ([]process, error) {
	all, err := kernelProcesses()
	if err != nil {
		return nil, err
	}
	var found []process
	for _, p := range all {
		if p.runsAs(uid) {
			found = append(found, process{pid: p.pid, started: p.started, command: p.command})
		}
	}
	return found, nil
}

// usersOfProcesses are the real, effective and saved user IDs of every process that runs.
func usersOfProcesses() ([]int, error) {
	all, err := kernelProcesses()
	if err != nil {
		return nil, err
	}
	var users []int
	for _, p := range all {
		if !p.zombie {
			users = append(users, p.ruid, p.euid, p.svuid)
		}
	}
	return users, nil
}

// endProcessOf ends a process that processesOf listed, if it is still that process.
func endProcessOf(uid int, listed process) error {
	now, err := readProcess(listed.pid)
	if err != nil || !stillTheSame(listed, now, uid) {
		return nil // gone, or another process now
	}
	return killProcess(listed.pid)
}
