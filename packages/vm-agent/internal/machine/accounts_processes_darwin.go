//go:build darwin

package machine

import "golang.org/x/sys/unix"

// processZombie is SZOMB in sys/proc.h: a process that has ended and waits for its parent to read
// its exit status. It runs nothing and holds nothing of its user.
const processZombie = 5

// processesOf asks the kernel for every process that runs as the user: its real, effective or saved
// user ID. A program with the set-user-ID bit, run by another user, has only its effective and saved
// IDs from its owner, and pkill -U and pgrep -U look at the real one only.
func processesOf(uid int) ([]process, error) {
	all, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return nil, err
	}
	var found []process
	for i := range all {
		if runsAs(&all[i], uid) {
			found = append(found, process{pid: int(all[i].Proc.P_pid), started: startedAt(&all[i])})
		}
	}
	return found, nil
}

// usersOfProcesses are the real, effective and saved user IDs of every process.
func usersOfProcesses() ([]int, error) {
	all, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return nil, err
	}
	var users []int
	for i := range all {
		p := &all[i]
		if p.Proc.P_stat != processZombie {
			users = append(users, int(p.Eproc.Pcred.P_ruid), int(p.Eproc.Ucred.Uid), int(p.Eproc.Pcred.P_svuid))
		}
	}
	return users, nil
}

func runsAs(p *unix.KinfoProc, uid int) bool {
	if p.Proc.P_stat == processZombie || p.Proc.P_pid <= 1 {
		return false
	}
	return int(p.Eproc.Pcred.P_ruid) == uid || int(p.Eproc.Ucred.Uid) == uid || int(p.Eproc.Pcred.P_svuid) == uid
}

func startedAt(p *unix.KinfoProc) int64 {
	return p.Proc.P_starttime.Sec*1_000_000 + int64(p.Proc.P_starttime.Usec)
}

// endProcessOf ends a process that processesOf listed, if it is still that process: one with the
// same start, still running as the user. A process ID can be given to a new process once the old
// one has gone.
func endProcessOf(uid int, p process) error {
	now, err := unix.SysctlKinfoProc("kern.proc.pid", p.pid)
	if err != nil || now.Proc.P_pid != int32(p.pid) || startedAt(now) != p.started || !runsAs(now, uid) {
		return nil // gone, or another process now
	}
	return unix.Kill(p.pid, unix.SIGKILL)
}
