//go:build !linux

package rootlessdocker

import (
	"errors"

	"github.com/workspace/vm-agent/internal/netns"
)

var errLinuxOnly = errors.New("rootless Docker runs only on Linux")

// ChildPID is not supported outside Linux.
func (h *Host) ChildPID() (int, error) { return 0, errLinuxOnly }

// NetworkNamespace is not supported outside Linux.
func (h *Host) NetworkNamespace() (netns.Target, error) { return netns.Target{}, errLinuxOnly }
