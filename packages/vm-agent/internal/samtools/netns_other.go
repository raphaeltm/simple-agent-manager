//go:build !linux

package samtools

import (
	"errors"
	"net"
)

var errNamespacesUnsupported = errors.New("samtools: network namespaces exist only on Linux")

func listenInNamespace(string, string, int) (net.Listener, error) {
	return nil, errNamespacesUnsupported
}

// NamespaceID is unsupported outside Linux.
func NamespaceID(string) (string, error) { return "", errNamespacesUnsupported }
