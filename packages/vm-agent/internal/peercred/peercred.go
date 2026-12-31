// Package peercred says which user is at the other end of a unix socket, as the kernel records it.
// A process cannot choose what it reports here, unlike anything it sends over the connection.
package peercred

import (
	"errors"
	"net"
)

// ErrUnsupported is returned where the kernel offers no way to ask.
var ErrUnsupported = errors.ErrUnsupported

// User returns the user id of the process at the other end of conn: the listener for a connection
// this process opened, the caller for one it accepted.
func User(conn *net.UnixConn) (int, error) {
	raw, err := conn.SyscallConn()
	if err != nil {
		return 0, err
	}
	var uid int
	var failed error
	if err := raw.Control(func(fd uintptr) { uid, failed = peerUser(int(fd)) }); err != nil {
		return 0, err
	}
	return uid, failed
}
