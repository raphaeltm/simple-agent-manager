//go:build !linux

package netns

import (
	"context"
	"errors"
	"net"
)

var errUnsupported = errors.New("network namespaces exist only on Linux")

// Identify is not supported outside Linux.
func Identify(string) (Target, error) { return Target{}, errUnsupported }

// DialContext is not supported outside Linux.
func DialContext(context.Context, Target, string, string) (net.Conn, error) {
	return nil, errUnsupported
}

// Listen is not supported outside Linux.
func Listen(Target, string, string) (net.Listener, error) { return nil, errUnsupported }
