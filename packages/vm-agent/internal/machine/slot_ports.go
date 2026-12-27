package machine

import (
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"strings"
	"time"
)

// Every workspace has a network of its own, so these are the same in each.
const (
	slotAgentPort   = 18100
	slotTunnelPort  = 18101
	slotIngressPort = 18102
	slotBrokerPort  = 18099
	brokerSocketEnv = "SAM_SLOT_BROKER_SOCKET"

	metadataBlockTimeout = 30 * time.Second
	metadataBlockPoll    = 50 * time.Millisecond
	relayRetryDelay      = 100 * time.Millisecond
)

// ConnectSlot runs inside a workspace, before its agent. The agent listens on loopback only and
// calls SAM at an address, so this passes connections from the machine to the agent, and from the
// agent to the machine's broker. Anywhere else it does nothing.
func ConnectSlot() error {
	broker := os.Getenv(brokerSocketEnv)
	if broker == "" {
		return nil
	}
	if os.Getenv("SAM_SLOT_AWAIT_METADATA_BLOCK") == "true" {
		if err := awaitMetadataBlock("/proc/net/route", metadataBlockTimeout); err != nil {
			return err
		}
	}
	return errors.Join(
		relay(fmt.Sprintf("127.0.0.1:%d", slotBrokerPort), "unix", broker),
		relay(fmt.Sprintf(":%d", slotIngressPort), "tcp", fmt.Sprintf("127.0.0.1:%d", slotTunnelPort)))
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
