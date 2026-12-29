package samtools

import (
	"fmt"
	"net"

	"github.com/workspace/vm-agent/internal/netns"
)

// listenInNamespace opens a TCP listener on 127.0.0.1:port (0: any free port) inside the network
// namespace at nsPath. The namespace entered must have identity wantID (see NamespaceID);
// otherwise it fails with ErrNamespaceChanged before entering it. The socket belongs to that
// namespace for its whole life, so only processes inside it can connect. It needs CAP_SYS_ADMIN,
// which the VM agent has as root on a rented VM. The switch itself, on a locked thread the caller
// never shares, is internal/netns.
func listenInNamespace(nsPath, wantID string, port int) (net.Listener, error) {
	listener, err := netns.Listen(netns.Target{Path: nsPath, ID: wantID}, "tcp", loopbackAddress(port))
	if err != nil {
		return nil, fmt.Errorf("listen in network namespace: %w", err)
	}
	return listener, nil
}

// NamespaceID identifies the network namespace at nsPath (device and inode), so a caller can tell
// whether a container's namespace is still the one its listener was opened in.
func NamespaceID(nsPath string) (string, error) {
	target, err := netns.Identify(nsPath)
	if err != nil {
		return "", err
	}
	return target.ID, nil
}
