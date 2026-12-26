//go:build !darwin

package machine

import (
	"errors"
	"net"
)

// listenerUser is only needed where workspaces share the machine's users.
func listenerUser(*net.UnixConn) (int, error) { return 0, errors.ErrUnsupported }
