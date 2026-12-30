//go:build darwin

package machine

import (
	"errors"
	"fmt"
	"unsafe"

	"golang.org/x/sys/unix"
)

// processZombie is SZOMB in sys/proc.h.
const processZombie = 5

// processListReads bounds the reads of the kernel's list of processes. Each read sizes a buffer
// first, and a list that grew past it in between answers ENOMEM, so the read is tried again. x/sys'
// SysctlKinfoProcSlice does that without end, so a chat that keeps starting processes could hold a
// cleanup past its deadline. Each read takes well under a millisecond; one that still fails after
// these is an error, and the user's number is not given to another chat.
const processListReads = 8

// kernelProcessList reads kern.proc.all once; tests replace it.
var kernelProcessList = func() ([]byte, error) { return unix.SysctlRaw("kern.proc.all") }

func readProcesses() ([]processInfo, error) {
	all, err := kinfoProcs()
	if err != nil {
		return nil, err
	}
	infos := make([]processInfo, 0, len(all))
	for i := range all {
		infos = append(infos, infoOf(&all[i]))
	}
	return complete(infos)
}

func kinfoProcs() ([]unix.KinfoProc, error) {
	for range processListReads {
		raw, err := kernelProcessList()
		if errors.Is(err, unix.ENOMEM) {
			continue // the list grew while it was read
		}
		if err != nil {
			return nil, err
		}
		if len(raw)%unix.SizeofKinfoProc != 0 {
			return nil, fmt.Errorf("the kernel's list of processes is %d bytes, not a multiple of %d", len(raw), unix.SizeofKinfoProc)
		}
		if len(raw) == 0 {
			return nil, nil // complete refuses it
		}
		all := make([]unix.KinfoProc, len(raw)/unix.SizeofKinfoProc)
		copy(unsafe.Slice((*byte)(unsafe.Pointer(&all[0])), len(raw)), raw)
		return all, nil
	}
	return nil, fmt.Errorf("the kernel's list of processes kept growing while it was read (%d reads)", processListReads)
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
		command: unix.ByteSliceToString(p.Proc.P_comm[:]),
	}
}

func killProcess(pid int) error { return unix.Kill(pid, unix.SIGKILL) }
