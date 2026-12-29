package machine

import (
	"net"
	"runtime"
	"strconv"
	"syscall"
	"testing"
	"time"
)

// freeLoopbackPort is a port nobody had a moment ago.
func freeLoopbackPort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	_ = l.Close()
	return port
}

// Checking that a block is free must not open it: until the number is claimed its rules are not
// loaded, so a probe that listened would complete the handshake of anyone connecting meanwhile.
func TestTheBlockProbeAcceptsNoConnection(t *testing.T) {
	port := freeLoopbackPort(t)
	fd, err := bindProbe(net.IPv4(127, 0, 0, 1), port)
	if err != nil {
		t.Fatalf("probe of a free port: %v", err)
	}
	defer syscall.Close(fd)
	conn, err := net.DialTimeout("tcp4", loopbackPort(port), time.Second)
	if err == nil {
		_ = conn.Close()
		t.Fatal("a connection to the port reached the probe")
	}
	// Linux refuses it; macOS lets the connect time out. Either way nothing answered.
	t.Logf("connecting during the probe: %v", err)
}

// The check the claim uses, not just its helper, binds without listening: a connection made while
// it runs gets no answer.
func TestTheFreeBlockCheckAcceptsNoConnectionWhileItRuns(t *testing.T) {
	number := accountLimit - 1 // the highest block, the least likely to be in use on a test host
	probed, connected := 0, false
	whileProbing = func(p int) {
		probed++
		if conn, err := net.DialTimeout("tcp4", loopbackPort(p), 200*time.Millisecond); err == nil {
			connected = true
			_ = conn.Close()
		}
	}
	t.Cleanup(func() { whileProbing = nil })
	if !samToolsBlockFree(number) {
		t.Skipf("block %v is in use on this host", samToolsPortsOf(number))
	}
	// Each port, on 127.0.0.1 and ::1.
	if want := 2 * len(samToolsPortsOf(number)); probed != want || connected {
		t.Fatalf("the check probed %d of %d ports without listening, connection answered: %v", probed, want, connected)
	}
}

// A probe that finds a port free means root can hold it. A program on the port's 127.0.0.1 or ::1
// keeps the number; next to one on the wildcard address, holdPort still binds 127.0.0.1.
func TestTheBlockProbeAgreesWithTheHold(t *testing.T) {
	for _, tc := range []struct {
		network, address string
		held             bool // judged held; otherwise judged free, and then root can hold it
	}{
		{"tcp4", "127.0.0.1", true},
		{"tcp6", "::1", true},
		// macOS binds 127.0.0.1 next to a wildcard listener; Linux refuses, so the number is skipped.
		{"tcp4", "0.0.0.0", runtime.GOOS != "darwin"},
		{"tcp6", "::", runtime.GOOS != "darwin"},
	} {
		t.Run(tc.address, func(t *testing.T) {
			port := freeLoopbackPort(t)
			l, err := net.Listen(tc.network, net.JoinHostPort(tc.address, strconv.Itoa(port)))
			if err != nil {
				t.Skipf("cannot listen on %s here: %v", tc.address, err)
			}
			defer l.Close()
			held := portHeld(net.IPv4(127, 0, 0, 1), port) || portHeld(net.IPv6loopback, port)
			if held != tc.held {
				t.Fatalf("a program on %s:%d judged held=%v, want %v", tc.address, port, held, tc.held)
			}
			if !held {
				h, err := holdPort(port)
				if err != nil {
					t.Fatalf("probe said free, but root cannot hold the port: %v", err)
				}
				h.release()
			}
		})
	}
}

// A port whose last connection is still in TIME_WAIT is free: root can hold it, and judging it
// taken would push every chat that follows a busy one to the next number.
func TestTheBlockProbeTakesAPortInTimeWaitAsFree(t *testing.T) {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	client, err := net.Dial("tcp4", l.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	server, err := l.Accept()
	if err != nil {
		t.Fatal(err)
	}
	_ = server.Close() // the listening side closes first, so its end waits in TIME_WAIT
	_, _ = client.Read(make([]byte, 1))
	_ = client.Close()
	_ = l.Close()
	if portHeld(net.IPv4(127, 0, 0, 1), port) {
		t.Fatalf("port %d with a connection in TIME_WAIT judged held", port)
	}
	// Control: the same port with a program on it is held.
	again, err := net.Listen("tcp4", loopbackPort(port))
	if err != nil {
		t.Fatal(err)
	}
	defer again.Close()
	if !portHeld(net.IPv4(127, 0, 0, 1), port) {
		t.Fatalf("port %d with a program on it judged free", port)
	}
}
