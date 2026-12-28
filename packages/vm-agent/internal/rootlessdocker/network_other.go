//go:build !linux

package rootlessdocker

import (
	"errors"

	"github.com/workspace/vm-agent/internal/netns"
)

// NetworkNamespace is not supported outside Linux.
func (h *Host) NetworkNamespace() (netns.Target, error) {
	return netns.Target{}, errors.New("rootless Docker runs only on Linux")
}
