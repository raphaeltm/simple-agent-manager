package machine

import (
	"net"

	"github.com/workspace/vm-agent/internal/peercred"
)

// listenerUser says which user listens at the other end.
func listenerUser(conn *net.UnixConn) (int, error) { return peercred.User(conn) }
