package resourcehistory

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/workspace/vm-agent/internal/container"
)

// For VM workspaces, resolve the network with the cgroup. Never assume a
// container has a private network just because it has a private cgroup.
type networkTarget struct {
	pid       string
	namespace os.FileInfo
	retryID   string
}

// The namespace is read through the container's first process, not Docker's SandboxKey: a
// daemon owned by the Docker user (RootlessKit) mounts its sandbox files in a mount namespace of
// its own, so that path does not exist on the VM. The process's ns/net link is the same
// namespace for both daemons.
func (c *Collector) discoverNetwork(ctx context.Context, id string) networkTarget {
	ctx, cancel := context.WithTimeout(ctx, c.cfg.SampleInterval)
	defer cancel()
	const format = "{{.HostConfig.NetworkMode}} {{.State.Pid}}"
	out, err := exec.CommandContext(ctx, container.DockerCLIPath(), "inspect", "--type", "container", "--format", format, "--", id).Output()
	if err != nil {
		return networkTarget{retryID: id}
	}
	info := strings.Fields(string(out))
	if len(info) != 2 || info[0] == "host" || info[0] == "none" || strings.HasPrefix(info[0], "container:") {
		return networkTarget{}
	}
	pid, err := strconv.Atoi(info[1])
	if err != nil || pid <= 0 {
		return networkTarget{}
	}
	namespace, err := os.Stat(filepath.Join(c.cfg.ProcRoot, info[1], "ns/net"))
	if err != nil {
		return networkTarget{retryID: id}
	}
	host, err := os.Stat(filepath.Join(c.cfg.ProcRoot, "self/ns/net"))
	if err != nil || os.SameFile(namespace, host) {
		return networkTarget{}
	}
	return networkTarget{pid: info[1], namespace: namespace}
}

// Recheck ownership around each read so a recycled PID cannot silently
// attribute a different workspace's traffic to this one.
func (target networkTarget) read(root string) (networkReading, bool) {
	current := func() bool {
		ns, err := os.Stat(filepath.Join(root, target.pid, "ns/net"))
		return err == nil && os.SameFile(ns, target.namespace)
	}
	if !current() {
		return nil, false
	}
	reading := readInterfaces(root, target.pid)
	if !current() {
		return nil, false
	}
	return reading, true
}

type interfaceBytes struct{ received, sent uint64 }
type networkReading map[string]interfaceBytes

// Measure Docker's ethN interfaces. Loopback and nested Docker bridges,
// tunnels and veth pairs would count internal transfers or the same bytes twice.
func readInterfaces(root, pid string) networkReading {
	raw, err := os.ReadFile(filepath.Join(root, pid, "net/dev"))
	if err != nil {
		return nil
	}
	reading := make(networkReading)
	for line := range strings.SplitSeq(string(raw), "\n") {
		name, data, ok := strings.Cut(strings.TrimSpace(line), ":")
		index, ethernet := strings.CutPrefix(name, "eth")
		if !ok || !ethernet {
			continue
		}
		if _, err := strconv.ParseUint(index, 10, 32); err != nil {
			continue
		}
		fields := strings.Fields(data)
		if len(fields) < 16 { // /proc/net/dev has eight RX and eight TX fields.
			return nil
		}
		rx, rxErr := strconv.ParseUint(fields[0], 10, 64)
		tx, txErr := strconv.ParseUint(fields[8], 10, 64)
		if rxErr != nil || txErr != nil {
			return nil
		}
		reading[name] = interfaceBytes{rx, tx}
	}
	return reading
}

// An interval can have zero traffic. Missing, reset or changed interfaces
// instead have no measurement. A reset on one may hide behind growth on another.
func networkDelta(before, after networkReading) (*uint64, *uint64) {
	if len(before) == 0 || len(before) != len(after) {
		return nil, nil
	}
	var received, sent uint64
	for name, current := range after {
		last, ok := before[name]
		if !ok || current.received < last.received || current.sent < last.sent {
			return nil, nil
		}
		received += current.received - last.received
		sent += current.sent - last.sent
	}
	return &received, &sent
}
