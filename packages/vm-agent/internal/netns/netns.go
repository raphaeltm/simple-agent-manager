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
)

// ErrNamespaceChanged means the namespace at a path is no longer the one that was
// resolved, for example because the process holding it exited and its pid was reused.
var ErrNamespaceChanged = errors.New("network namespace changed")

// Target is a network namespace by path, with the identity it must still have when
// it is entered. The path alone is not enough: /proc/<pid>/ns/net names whatever
// process holds that pid now.
type Target struct {
	Path string
	ID   string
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
