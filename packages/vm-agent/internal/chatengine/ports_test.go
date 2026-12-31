//go:build linux

package chatengine

import (
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestMain makes this test binary the port proxy, as Docker starts it, for the tests below.
func TestMain(m *testing.M) {
	if program := os.Getenv("SAM_TEST_PROXY"); program != "" {
		dockerProxy, controlSocket = program, os.Getenv("SAM_TEST_CONTROL")
		stop := make(chan struct{})
		go func() { // what Go does now and then by itself
			for {
				select {
				case <-stop:
					return
				default:
					runtime.GC()
				}
			}
		}()
		code := RunPortProxy(os.Args[1:])
		close(stop)
		os.Exit(code)
	}
	os.Exit(m.Run())
}

// rootlessKit answers as RootlessKit's API does.
type rootlessKit struct {
	mu     sync.Mutex
	open   map[int]port
	next   int
	closed []int
	refuse func(port) string
	// listeners is nil in a test that needs no real sockets.
	listeners map[int]net.Listener
}

func startRootlessKit(t *testing.T) (*rootlessKit, string) {
	t.Helper()
	socket := filepath.Join(t.TempDir(), "api.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	k := &rootlessKit{open: map[int]port{}}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/ports", func(w http.ResponseWriter, _ *http.Request) {
		k.mu.Lock()
		defer k.mu.Unlock()
		all := []openPort{}
		for id, p := range k.open {
			all = append(all, openPort{id, p})
		}
		_ = json.NewEncoder(w).Encode(all)
	})
	mux.HandleFunc("POST /v1/ports", func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(20 * time.Millisecond) // a busy machine: time enough for Go to clean up
		k.mu.Lock()
		defer k.mu.Unlock()
		var p port
		if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if k.refuse != nil {
			if why := k.refuse(p); why != "" {
				http.Error(w, why, http.StatusInternalServerError)
				return
			}
		}
		for _, other := range k.open {
			if other.Proto == p.Proto && other.ParentPort == p.ParentPort && other.ParentIP == p.ParentIP {
				http.Error(w, "conflict", http.StatusBadRequest)
				return
			}
		}
		k.next++
		if k.listeners != nil {
			listener, err := net.Listen(p.Proto, net.JoinHostPort(p.ParentIP, strconv.Itoa(p.ParentPort))) // as RootlessKit does
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			k.listeners[k.next] = listener
		}
		k.open[k.next] = p
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(openPort{k.next, p})
	})
	mux.HandleFunc("DELETE /v1/ports/{id}", func(w http.ResponseWriter, r *http.Request) {
		k.mu.Lock()
		defer k.mu.Unlock()
		id, _ := strconv.Atoi(r.PathValue("id"))
		delete(k.open, id)
		if listener := k.listeners[id]; listener != nil {
			_ = listener.Close()
		}
		k.closed = append(k.closed, id)
	})
	server := &http.Server{Handler: mux}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	return k, socket
}

func (k *rootlessKit) state() (open, closed int) {
	k.mu.Lock()
	defer k.mu.Unlock()
	return len(k.open), len(k.closed)
}

// startAsDocker starts the proxy with the files Docker gives it, and returns its answer.
func startAsDocker(t *testing.T, socket, script string, args ...string) (answer string, cmd *exec.Cmd) {
	t.Helper()
	proxy := filepath.Join(t.TempDir(), "docker-proxy")
	if err := os.WriteFile(proxy, []byte("#!/bin/sh\n"+script), 0o755); err != nil {
		t.Fatal(err)
	}
	ready, readyWrite, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer ready.Close()
	listening, listeningWrite, err := os.Pipe() // stands for the socket: any open file does
	if err != nil {
		t.Fatal(err)
	}
	defer listening.Close()
	defer listeningWrite.Close()
	cmd = exec.Command(os.Args[0], args...)
	cmd.Env = append(os.Environ(), "SAM_TEST_PROXY="+proxy, "SAM_TEST_CONTROL="+socket)
	cmd.ExtraFiles = []*os.File{readyWrite}
	if slices.Contains(args, useListenFile) {
		cmd.ExtraFiles = append(cmd.ExtraFiles, listeningWrite)
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	_ = readyWrite.Close()
	got := make(chan string, 1)
	go func() {
		raw := make([]byte, 200)
		n, _ := ready.Read(raw)
		rest := []byte{}
		if strings.HasPrefix(string(raw[:n]), "1") {
			rest, _ = io.ReadAll(ready)
		}
		got <- string(raw[:n]) + string(rest)
	}()
	select {
	case answer = <-got:
	case <-time.After(20 * time.Second):
		t.Fatal("no answer")
	}
	return answer, cmd
}

var published = []string{"-proto", "tcp", "-host-ip", "0.0.0.0", "-host-port", "8080", "-container-ip", "172.17.0.2", "-container-port", "80", "-use-listen-fd"}

// A file that Go cleans up while the port is being opened ended the answer to Docker before there was
// one, so that a container now and then did not start.
func TestPortProxyKeepsDockersFiles(t *testing.T) {
	kit, socket := startRootlessKit(t)
	// It answers on the first file only if it got the second one too.
	answer, cmd := startAsDocker(t, socket, `[ -e /proc/self/fd/4 ] && printf '0\n' >&3; exec 3>&-; exec sleep 30`, published...)
	if answer != "0\n" {
		t.Fatalf("Docker got %q", answer)
	}
	if open, _ := kit.state(); open != 1 {
		t.Errorf("%d ports are open, want 1", open)
	}
	// Docker ends its proxy like this, and expects the port to be free then.
	if err := cmd.Process.Signal(os.Interrupt); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err != nil {
		t.Errorf("the proxy ended with %v", err)
	}
	if open, closed := kit.state(); open != 0 || closed != 1 {
		t.Errorf("after the end %d ports are open and %d were closed", open, closed)
	}
}

func TestPortProxyWithoutListeningFile(t *testing.T) {
	_, socket := startRootlessKit(t)
	args := slices.DeleteFunc(slices.Clone(published), func(arg string) bool { return arg == useListenFile })
	if answer, _ := startAsDocker(t, socket, `[ -e /proc/self/fd/4 ] || printf '0\n' >&3; exec 3>&-; exec sleep 30`, args...); answer != "0\n" {
		t.Fatalf("Docker got %q: the proxy was given a file it did not ask for", answer)
	}
}

func TestPortProxySaysWhyNot(t *testing.T) {
	kit, socket := startRootlessKit(t)
	kit.refuse = func(port) string { return "address already in use" }
	answer, cmd := startAsDocker(t, socket, `echo must not run >&3`, published...)
	if !strings.HasPrefix(answer, "1\n") || !strings.Contains(answer, "8080") || !strings.Contains(answer, "address already in use") {
		t.Errorf("Docker got %q", answer)
	}
	if err := cmd.Wait(); err == nil {
		t.Error("the proxy did not fail")
	}
}

func TestPortProxyTakesOverAStalePort(t *testing.T) {
	kit, socket := startRootlessKit(t)
	kit.open[1], kit.next = port{Proto: "tcp4", ParentIP: "0.0.0.0", ParentPort: 8080}, 1
	if answer, _ := startAsDocker(t, socket, `printf '0\n' >&3; exec sleep 30`, published...); answer != "0\n" {
		t.Fatalf("Docker got %q", answer)
	}
	if _, ok := kit.open[1]; ok || len(kit.open) != 1 {
		t.Errorf("open ports: %v", kit.open)
	}
}

// The same number for another protocol is another port.
func TestPortProxyLeavesOtherPortsAlone(t *testing.T) {
	kit, socket := startRootlessKit(t)
	kit.open[1], kit.next = port{Proto: "udp4", ParentIP: "0.0.0.0", ParentPort: 8080}, 2
	kit.open[2] = port{Proto: "tcp4", ParentIP: "0.0.0.0", ParentPort: 8080}
	if answer, _ := startAsDocker(t, socket, `printf '0\n' >&3; exec sleep 30`, published...); answer != "0\n" {
		t.Fatalf("Docker got %q", answer)
	}
	if _, ok := kit.open[1]; !ok || len(kit.open) != 2 {
		t.Errorf("open ports: %v", kit.open)
	}
}

// Docker waits for an answer until nobody has its file open any more, and wants to know how it ended.
func TestPortProxyEndsAsDockersProxyDoes(t *testing.T) {
	kit, socket := startRootlessKit(t)
	answer, cmd := startAsDocker(t, socket, `exec 3>&-; sleep 0.3; exit 7`, published...)
	if answer != "" {
		t.Errorf("Docker got %q", answer)
	}
	if cmd.ProcessState != nil {
		t.Error("the answer came only with the end")
	}
	var ended *exec.ExitError
	if err := cmd.Wait(); !errors.As(err, &ended) || ended.ExitCode() != 7 {
		t.Errorf("it ended with %v, want 7", err)
	}
	if open, _ := kit.state(); open != 0 {
		t.Errorf("%d ports are still open", open)
	}
}

func TestMainLeavesOtherCommandsAlone(t *testing.T) {
	for _, argv := range [][]string{nil, {"vm-agent"}, {"vm-agent", "machine", "run"}, {"/opt/sam/bin/vm-agent", "slot"}} {
		if code, ok := Main(argv); ok || code != 0 {
			t.Errorf("%v: taken over with %d", argv, code)
		}
	}
}

// Docker publishes a port on every address with two proxies, first for IPv4 and then for IPv6.
func TestPortProxyPublishesForBothKindsOfAddress(t *testing.T) {
	free, err := net.Listen("tcp6", "[::]:0")
	if err != nil {
		t.Skipf("no IPv6 here: %v", err)
	}
	number := strconv.Itoa(free.Addr().(*net.TCPAddr).Port)
	_ = free.Close()
	kit, socket := startRootlessKit(t)
	kit.listeners = map[int]net.Listener{}
	t.Cleanup(func() {
		for _, listener := range kit.listeners {
			_ = listener.Close()
		}
	})
	for host, reach := range map[string]string{"0.0.0.0": "127.0.0.1", "::": "::1"} {
		args := slices.Clone(published)
		args[3], args[5] = host, number
		if answer, _ := startAsDocker(t, socket, `printf '0\n' >&3; exec sleep 30`, args...); answer != "0\n" {
			t.Fatalf("%s: Docker got %q", host, answer)
		}
		conn, err := net.Dial("tcp", net.JoinHostPort(reach, number))
		if err != nil {
			t.Fatal(err)
		}
		_ = conn.Close()
	}
}

// Only a network without IPv6 is no failure, and only for a port that Docker publishes for IPv4 as well.
func TestPortProxyDoesWithoutIPv6(t *testing.T) {
	const missing = "listen tcp6 [::]:8080: socket: address family not supported by protocol"
	for name, check := range map[string]struct {
		address, refusal string
		published        bool
	}{
		"no IPv6":                    {"::", missing, true},
		"no IPv6 address":            {"::", "listen tcp6 [::]:8080: bind: cannot assign requested address", true},
		"taken":                      {"::", "listen tcp6 [::]:8080: bind: address already in use", false},
		"another failure":            {"::", "it broke", false},
		"no IPv6, but only that one": {"::1", missing, false},
	} {
		t.Run(name, func(t *testing.T) {
			kit, socket := startRootlessKit(t)
			kit.refuse = func(p port) string { return map[string]string{"tcp6": check.refusal}[p.Proto] }
			args := slices.Clone(published)
			args[3] = check.address
			answer, _ := startAsDocker(t, socket, `printf '0\n' >&3; exec sleep 30`, args...)
			if (answer == "0\n") != check.published || (!check.published && !strings.Contains(answer, check.refusal)) {
				t.Errorf("Docker got %q", answer)
			}
		})
	}
}

func TestProxyPort(t *testing.T) {
	for _, bad := range [][]string{nil, {"-host-port"}, {"-proto", "tcp", "-host-ip", "0.0.0.0", "-host-port", "0"},
		{"-proto", "tcp", "-host-ip", "nowhere", "-host-port", "80"}, {"-proto", "sctp", "-host-ip", "0.0.0.0", "-host-port", "80"}} {
		if got, err := proxyPort(bad); err == nil {
			t.Errorf("%v gave %+v", bad, got)
		}
	}
	for host, want := range map[string]port{
		"::":      {Proto: "udp6", ParentIP: "::", ParentPort: 53, ChildIP: "::1", ChildPort: 53},
		"0.0.0.0": {Proto: "udp4", ParentIP: "0.0.0.0", ParentPort: 53, ChildPort: 53},
	} {
		if got, err := proxyPort([]string{"-proto", "udp", "-host-ip", host, "-host-port", "53"}); err != nil || got != want {
			t.Errorf("got %+v %v, want %+v", got, err, want)
		}
	}
}
