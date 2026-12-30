package rootlessdocker

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/workspace/vm-agent/internal/netns"
)

// A dial into the detached namespace can run on the agent's main thread, which is what
// /proc/self/ns/net shows. Resolving the namespace while other goroutines dial into it
// must not mistake it for the agent's own.
func TestNetworkNamespaceResolvesWhileOtherGoroutinesDial(t *testing.T) {
	h, _ := startRootlessKitChild(t, `exec sleep 60`)
	target, err := h.NetworkNamespace()
	if err != nil {
		t.Fatalf("NetworkNamespace: %v", err)
	}
	defer target.Close()
	listener, err := netns.Listen(target, "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen in the detached namespace: %v", err)
	}
	defer listener.Close()
	go func() {
		for {
			c, err := listener.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()

	stop := make(chan struct{})
	var wg sync.WaitGroup
	var dials sync.Map
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			n := 0
			for {
				select {
				case <-stop:
					dials.Store(i, n)
					return
				default:
				}
				if c, err := netns.DialContext(context.Background(), target, "tcp", listener.Addr().String()); err == nil {
					_ = c.Close()
					n++
				}
			}
		}(i)
	}
	resolved, refused := 0, 0
	var firstRefusal error
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); {
		got, err := h.NetworkNamespace()
		if err != nil {
			refused++
			if firstRefusal == nil {
				firstRefusal = err
			}
			continue
		}
		_ = got.Close()
		resolved++
	}
	close(stop)
	wg.Wait()
	total := 0
	dials.Range(func(_, n any) bool { total += n.(int); return true })
	if total < 100 || resolved+refused < 100 {
		t.Fatalf("too little happened to test anything: %d dials, %d resolutions", total, resolved+refused)
	}
	if refused > 0 {
		t.Fatalf("%d of %d resolutions refused while other goroutines dialled; first: %v", refused, resolved+refused, firstRefusal)
	}
}

const terminalProbeEnv = "SAM_ROOTLESSDOCKER_TERMINAL_PROBE"

// The Docker user can bind any device over the namespace file. Opening a terminal makes
// it the controlling terminal of a session leader that has none, as the agent is under
// systemd, and the terminal's owner could then signal the agent. The resolver must not
// open what it has not shown to be a namespace file. The resolution runs in a child of
// this test that leads its own session, the agent's situation.
func TestNetworkNamespaceDoesNotOpenADeviceBoundInPlace(t *testing.T) {
	master, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		skipUnlessRequired(t, "no pseudo-terminals here: "+err.Error())
	}
	defer master.Close()
	if err := unix.IoctlSetPointerInt(int(master.Fd()), unix.TIOCSPTLCK, 0); err != nil {
		t.Fatal(err)
	}
	n, err := unix.IoctlGetInt(int(master.Fd()), unix.TIOCGPTN)
	if err != nil {
		t.Fatal(err)
	}
	h := startChildWithBound(t, "/dev/pts/"+strconv.Itoa(n))

	probe := exec.Command(os.Args[0], "-test.run", "^TestTerminalProbe$", "-test.count=1", "-test.v")
	probe.Env = append(os.Environ(), terminalProbeEnv+"="+h.runDir+":"+strconv.Itoa(h.uid))
	probe.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	out, err := probe.CombinedOutput()
	if err != nil {
		t.Fatalf("probe failed: %v\n%s", err, out)
	}
	if !strings.Contains(string(out), "--- PASS: TestTerminalProbe") {
		t.Fatalf("probe did not run:\n%s", out)
	}
}

// TestTerminalProbe is the child of TestNetworkNamespaceDoesNotOpenADeviceBoundInPlace;
// run on its own it does nothing.
func TestTerminalProbe(t *testing.T) {
	spec, ok := os.LookupEnv(terminalProbeEnv)
	if !ok {
		t.Skip("run by TestNetworkNamespaceDoesNotOpenADeviceBoundInPlace")
	}
	runDir, uid, _ := strings.Cut(spec, ":")
	h := &Host{runDir: runDir}
	h.uid, _ = strconv.Atoi(uid)
	if tty, err := os.Open("/dev/tty"); err == nil {
		_ = tty.Close()
		t.Fatal("the probe has a controlling terminal before resolving; it cannot test anything")
	}
	_, err := h.NetworkNamespace()
	if !errors.Is(err, errNotDockerUserNamespace) || !strings.Contains(err.Error(), "not a namespace file") {
		t.Fatalf("error = %v, want a refused device", err)
	}
	if tty, err := os.Open("/dev/tty"); err == nil {
		_ = tty.Close()
		t.Fatal("resolving the namespace gave the agent a controlling terminal: the device was opened")
	}
}
