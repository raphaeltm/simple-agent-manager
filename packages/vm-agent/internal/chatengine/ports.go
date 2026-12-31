package chatengine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// A test has its own.
var (
	dockerProxy   = "/usr/local/bin/docker-proxy"
	controlSocket = ControlSocket
)

const (
	// Docker waits on this file of its proxy for "0\n", or "1\n" and a reason.
	proxyReadyFile = 3
	// Docker's listening socket, given together with the argument useListenFile.
	proxyListenFile = 4
	useListenFile   = "-use-listen-fd"
	portTimeout     = 10 * time.Second
)

// port is one published port as RootlessKit's API names it.
type port struct {
	Proto      string `json:"proto"`
	ParentIP   string `json:"parentIP,omitempty"`
	ParentPort int    `json:"parentPort"`
	ChildIP    string `json:"childIP,omitempty"`
	ChildPort  int    `json:"childPort"`
}

type openPort struct {
	ID   int  `json:"id"`
	Spec port `json:"spec"`
}

// RunPortProxy stands in for Docker's own proxy. Docker publishes a port inside its network, which
// RootlessKit keeps apart from the chat's. So this first asks RootlessKit to pass the port on from the
// chat's network, then runs Docker's proxy, and closes the port when that ends. Docker does this
// itself only in its rootless mode, which ignores the memory and processor limits of containers.
func RunPortProxy(args []string) int {
	// Each file is opened here once and used to the end: Go closes a file nothing refers to any more,
	// and Docker takes the end of the first one as an answer.
	files := []*os.File{os.NewFile(proxyReadyFile, "ready")}
	if slices.Contains(args, useListenFile) || slices.Contains(args, "-"+useListenFile) {
		files = append(files, os.NewFile(proxyListenFile, "listen"))
	}
	client := portClient(controlSocket)
	ctx, cancel := context.WithTimeout(context.Background(), portTimeout)
	defer cancel()
	wanted, err := proxyPort(args)
	var id int
	if err == nil {
		id, err = client.open(ctx, wanted)
	}
	if err != nil {
		fmt.Fprintf(files[0], "1\n%s", err)
		return 1
	}
	code := runProxy(args, files)
	closing, cancelClosing := context.WithTimeout(context.Background(), portTimeout)
	defer cancelClosing()
	if id != 0 {
		if err := client.close(closing, id); err != nil {
			slog.Error("published port not closed", "port", wanted.ParentPort, "error", err)
		}
	}
	return code
}

// runProxy passes on the files and signals that Docker gives its proxy, and returns its exit status.
func runProxy(args []string, files []*os.File) int {
	cmd := exec.Command(dockerProxy, args...)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	cmd.SysProcAttr = endsWithParent()
	cmd.ExtraFiles = files
	signals := make(chan os.Signal, 4)
	signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	defer signal.Stop(signals)
	// The proxy ends with the thread that started it (endsWithParent), not only with this process.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := cmd.Start(); err != nil {
		slog.Error("Docker's port proxy did not start", "error", err)
		return 1
	}
	// Only the proxy keeps them, so that Docker notices if it ends without an answer.
	for _, file := range files {
		_ = file.Close()
	}
	go func() {
		for sig := range signals {
			_ = cmd.Process.Signal(sig)
		}
	}()
	err := cmd.Wait()
	var ended *exec.ExitError
	if errors.As(err, &ended) && ended.ExitCode() >= 0 {
		return ended.ExitCode()
	}
	return 0 // ended by a signal, which is how Docker stops it
}

// proxyPort reads the port from the arguments Docker gives its proxy: "-proto tcp -host-ip 0.0.0.0
// -host-port 8080 -container-ip ... -container-port ... -use-listen-fd".
func proxyPort(args []string) (port, error) {
	value := func(name string) string {
		for i, arg := range args[:max(0, len(args)-1)] {
			if arg == "-"+name || arg == "--"+name {
				return args[i+1]
			}
		}
		return ""
	}
	number, err := strconv.Atoi(value("host-port"))
	if err != nil || number < 1 || number > 65535 {
		return port{}, fmt.Errorf("unexpected port %q", value("host-port"))
	}
	host, err := netip.ParseAddr(value("host-ip"))
	if err != nil {
		return port{}, fmt.Errorf("unexpected address of a published port: %w", err)
	}
	proto := value("proto")
	if proto != "tcp" && proto != "udp" {
		return port{}, fmt.Errorf("SAM cannot publish a %q port", proto)
	}
	// With "tcp" alone, RootlessKit takes 0.0.0.0 for IPv6 too, and Docker's next request, for ::, fails.
	p := port{Proto: proto + "4", ParentIP: host.String(), ParentPort: number, ChildPort: number}
	if host.Is6() {
		p.Proto, p.ChildIP = proto+"6", "::1"
	}
	return p, nil
}

type portAPI struct{ http *http.Client }

func portClient(socket string) portAPI {
	return portAPI{&http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		},
	}}}
}

// open returns the port's number at RootlessKit, or 0 if there was nothing to open. A port that a killed
// proxy left open is taken over. Docker publishes a port on every address for IPv6 too, which the chat's
// network may not have: IPv4 then has to do.
func (a portAPI) open(ctx context.Context, wanted port) (int, error) {
	var opened openPort
	err := a.call(ctx, http.MethodPost, "/v1/ports", wanted, &opened)
	if err == nil {
		return opened.ID, nil
	}
	if stale := a.find(ctx, wanted); stale != 0 && a.close(ctx, stale) == nil {
		if err = a.call(ctx, http.MethodPost, "/v1/ports", wanted, &opened); err == nil {
			return opened.ID, nil
		}
	}
	if wanted.ParentIP == netip.IPv6Unspecified().String() && lacksIPv6(err) {
		slog.Warn("port not published for IPv6", "port", wanted.ParentPort, "error", err)
		return 0, nil
	}
	return 0, fmt.Errorf("publish port %d: %w", wanted.ParentPort, err)
}

// lacksIPv6 looks for the kernel's words: RootlessKit passes on no more than the text of its error.
func lacksIPv6(err error) bool {
	return strings.Contains(err.Error(), syscall.EAFNOSUPPORT.Error()) || strings.Contains(err.Error(), syscall.EADDRNOTAVAIL.Error())
}

func (a portAPI) find(ctx context.Context, wanted port) int {
	var all []openPort
	if err := a.call(ctx, http.MethodGet, "/v1/ports", nil, &all); err != nil {
		return 0
	}
	for _, p := range all {
		if p.Spec.Proto == wanted.Proto && p.Spec.ParentPort == wanted.ParentPort && p.Spec.ParentIP == wanted.ParentIP {
			return p.ID
		}
	}
	return 0
}

func (a portAPI) close(ctx context.Context, id int) error {
	return a.call(ctx, http.MethodDelete, "/v1/ports/"+strconv.Itoa(id), nil, nil)
}

func (a portAPI) call(ctx context.Context, method, path string, send, receive any) error {
	var body io.Reader
	if send != nil {
		raw, err := json.Marshal(send)
		if err != nil {
			return err
		}
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://rootlesskit"+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := a.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		reason, _ := io.ReadAll(io.LimitReader(resp.Body, 500))
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, bytes.TrimSpace(reason))
	}
	if receive == nil {
		return nil
	}
	return json.NewDecoder(resp.Body).Decode(receive)
}
