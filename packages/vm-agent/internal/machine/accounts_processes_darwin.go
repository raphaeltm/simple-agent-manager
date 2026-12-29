//go:build darwin

package machine

import "golang.org/x/sys/unix"

// processZombie is SZOMB in sys/proc.h.
const processZombie = 5

func readProcesses() ([]processInfo, error) {
	all, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return nil, err
	}
	infos := make([]processInfo, 0, len(all))
	for i := range all {
		infos = append(infos, infoOf(&all[i]))
	}
	return complete(infos)
}

func readProcess(pid int) (processInfo, error) {
	p, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil {
		return processInfo{}, err
	}
	return infoOf(p), nil
}

func infoOf(p *unix.KinfoProc) processInfo {
	return processInfo{
		pid:     int(p.Proc.P_pid),
		started: p.Proc.P_starttime.Sec*1_000_000 + int64(p.Proc.P_starttime.Usec),
		zombie:  p.Proc.P_stat == processZombie,
		ruid:    int(p.Eproc.Pcred.P_ruid),
		euid:    int(p.Eproc.Ucred.Uid),
		svuid:   int(p.Eproc.Pcred.P_svuid),
	}
}

func killProcess(pid int) error { return unix.Kill(pid, unix.SIGKILL) }
