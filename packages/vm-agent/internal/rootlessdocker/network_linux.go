//go:build linux

package rootlessdocker

import (
	"fmt"
	"strconv"

	"golang.org/x/sys/unix"

	"github.com/workspace/vm-agent/internal/netns"
)

// NetworkNamespace is RootlessKit's network namespace, where every container of the
// Docker user has its address. The agent's port proxy dials container ports there.
//
// It is accepted only if the process holding it belongs to the Docker user and is
// still the process the pid file named: a pidfd taken before the checks must still
// be live after them, so a pid reused in between is refused rather than trusted.
// Dialing into a namespace the Docker user already controls gives the agent no reach
// a workspace does not already have.
func (h *Host) NetworkNamespace() (netns.Target, error) {
	pid, err := h.ChildPID()
	if err != nil {
		return netns.Target{}, err
	}
	pidfd, err := unix.PidfdOpen(pid, 0)
	if err != nil {
		return netns.Target{}, fmt.Errorf("RootlessKit child %d is not running: %w", pid, err)
	}
	defer unix.Close(pidfd)

	proc := "/proc/" + strconv.Itoa(pid)
	var st unix.Stat_t
	if err := unix.Stat(proc, &st); err != nil {
		return netns.Target{}, fmt.Errorf("read RootlessKit child %d: %w", pid, err)
	}
	if int(st.Uid) != h.uid {
		return netns.Target{}, fmt.Errorf("RootlessKit child %d belongs to uid %d, not the Docker user %d", pid, st.Uid, h.uid)
	}
	target, err := netns.Identify(proc + "/ns/net")
	if err != nil {
		return netns.Target{}, err
	}
	if err := unix.PidfdSendSignal(pidfd, 0, nil, 0); err != nil {
		return netns.Target{}, fmt.Errorf("RootlessKit child %d exited while its namespace was read: %w", pid, err)
	}
	return target, nil
}
