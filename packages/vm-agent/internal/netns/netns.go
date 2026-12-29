// Package netns opens TCP connections and listeners inside another network namespace.
//
// On a node whose workspaces run on the Docker user's daemon, every container
// address lives in RootlessKit's network namespace, which the VM's own namespace
// cannot route to. The agent's port proxy and local forward dial there through this
// package, and the git credential endpoint listens there for the containers. Only
// sockets are made in the namespace: nothing else the agent does moves, and the
// caller's thread never changes namespace.
package netns

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
)

// ErrNamespaceChanged means the namespace at a path is no longer the one that was
// resolved, for example because the process holding it exited and its pid was reused.
var ErrNamespaceChanged = errors.New("network namespace changed")

// Target is a network namespace, with the identity it must still have when it is
// entered. A target made by Identify names it by path, which alone is not enough:
// /proc/<pid>/ns/net names whatever process holds that pid now, so the path is opened
// again and checked against ID before entering. A target made by FromFile holds the
// namespace open, and entering it uses that descriptor and never a path.
type Target struct {
	Path string
	ID   string
	file *os.File
}

// Close releases the descriptor a FromFile target holds. It does nothing for a target
// named by path.
func (t Target) Close() error {
	if t.file == nil {
		return nil
	}
	return t.file.Close()
}

// literalAddress refuses an address whose host is not an IP literal, so nothing is
// ever resolved by name while the thread is inside the other namespace.
func literalAddress(address string) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return fmt.Errorf("address %q: %w", address, err)
	}
	if _, err := netip.ParseAddr(host); err != nil {
		return fmt.Errorf("address %q: host must be an IP literal", address)
	}
	return nil
}

func checkNetwork(network string) error {
	switch network {
	case "tcp", "tcp4", "tcp6":
		return nil
	}
	return fmt.Errorf("network %q: only tcp is supported in another namespace", network)
}
