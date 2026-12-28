package machine

import (
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"runtime"
	"strings"
	"time"
)

// slotPorts are what a slot's agent listens on, all of them on loopback: for the agent itself, for
// what comes in through the tunnel (on a Mac that is a socket, see accountLauncher.socket), and for its
// own calls to the machine's broker.
type slotPorts struct{ Agent, Tunnel, Broker int }

// Every container has a network of its own, so these are the same in each.
var containerPorts = slotPorts{Agent: 18100, Tunnel: 18101, Broker: 18099}

const (
	// slotIngressPort is where a container lets the machine in, which cannot reach its loopback.
	slotIngressPort = 18102
	brokerSocketEnv = "SAM_SLOT_BROKER_SOCKET"
	brokerPortEnv   = "SAM_SLOT_BROKER_PORT"
	// ownNetworkEnv is set for a slot whose network is its own, and not the machine's.
	ownNetworkEnv = "SAM_SLOT_OWN_NETWORK"

	metadataBlockTimeout = 30 * time.Second
	metadataBlockPoll    = 50 * time.Millisecond
	relayRetryDelay      = 100 * time.Millisecond
)

// SlotHasOwnNetwork is true only inside the Linux container started with a dedicated network.
func SlotHasOwnNetwork() bool {
	return runtime.GOOS == "linux" && os.Getenv(ownNetworkEnv) == "true"
}

// ConnectSlot runs inside a workspace, before its agent. The agent listens on loopback only and
// calls SAM at an address, so this passes connections from the machine to the agent, and from the
// agent to the machine's broker. Anywhere else it does nothing.
func ConnectSlot() error {
	broker := os.Getenv(brokerSocketEnv)
	if broker == "" {
		return nil
	}
	toBroker := relay("127.0.0.1:"+os.Getenv(brokerPortEnv), "unix", broker)
	if os.Getenv(ownNetworkEnv) != "true" {
		return toBroker
	}
	if err := awaitMetadataBlock("/proc/net/route", metadataBlockTimeout); err != nil {
		return err
	}
	return errors.Join(toBroker,
		relay(fmt.Sprintf(":%d", slotIngressPort), "tcp", fmt.Sprintf("127.0.0.1:%d", containerPorts.Tunnel)))
}

// awaitMetadataBlock waits until the machine has made its metadata network unreachable from here.
// The kernel lists such a route as "*  0000FEA9 (169.254.0.0)  ...  0000FFFF (/16)".
func awaitMetadataBlock(routes string, timeout time.Duration) error {
	for deadline := time.Now().Add(timeout); ; time.Sleep(metadataBlockPoll) {
		raw, err := os.ReadFile(routes)
		if err != nil {
			return err
		}
		for _, line := range strings.Split(string(raw), "\n") {
			fields := strings.Fields(line)
			if len(fields) > 7 && fields[0] == "*" && fields[1] == "0000FEA9" && fields[7] == "0000FFFF" {
				return nil
			}
		}
		if time.Now().After(deadline) {
			return errors.New("the machine did not close its metadata network to this workspace")
		}
	}
}

// relay passes every connection to listen on to another address.
func relay(listen, network, to string) error {
	listener, err := net.Listen("tcp", listen)
	if err != nil {
		return err
	}
	go func() {
		for {
			in, err := listener.Accept()
			if errors.Is(err, net.ErrClosed) {
				return
			}
			if err != nil { // too many open files, for example: that passes
				slog.Warn("machine: relay could not accept", "listen", listen, "error", err)
				time.Sleep(relayRetryDelay)
				continue
			}
			go func() {
				defer in.Close()
				out, err := net.Dial(network, to)
				if err != nil {
					return // the caller sees a closed connection and tries again
				}
				defer out.Close()
				done := make(chan struct{})
				go func() { pass(out, in); close(done) }()
				pass(in, out)
				<-done
			}()
		}
	}()
	return nil
}

// pass copies one direction and then closes only that direction, as the sender did.
func pass(to, from net.Conn) {
	_, _ = io.Copy(to, from)
	if half, ok := to.(interface{ CloseWrite() error }); ok {
		_ = half.CloseWrite()
	}
}
