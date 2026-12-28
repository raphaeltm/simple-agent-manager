// Package rootlessdocker runs a node's workspaces on a Docker daemon owned by an
// ordinary VM user instead of root, so containers started through it are not root on
// the VM. The control plane chooses the mode when it creates the node and records it;
// this package sets the daemon up, keeps the metadata block in place, and reports what
// it applied so the control plane can refuse a node that diverges from its record.
package rootlessdocker

import (
	"bytes"
	"context"
	_ "embed"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

//go:embed setup.sh
var setupScript []byte

// Mode is the Docker mode this package reports once setup has run.
const Mode = config.DockerModeRootless

// DaemonUnit is the systemd user unit setup.sh installs for the Docker user's daemon
// (/etc/systemd/user/sam-docker.service). TestSetupScriptInstallsTheDaemonUnit keeps the two in step.
const DaemonUnit = "sam-docker.service"

// metadataAddress is the cloud metadata service that holds node credentials on every
// supported provider. Containers of the Docker user must never reach it. It is the
// destination the firewall blocks, not an address this package connects to.
const metadataAddress = "169.254.169.254" // NOSONAR: blocked destination, never dialled

// maxProblemLength keeps a reported problem within what the control plane stores.
const maxProblemLength = 400

// runFunc runs a command and returns its combined output. Tests replace it.
type runFunc func(ctx context.Context, stdin []byte, name string, args ...string) ([]byte, error)

func runCommand(ctx context.Context, stdin []byte, name string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	return cmd.CombinedOutput()
}

// Host is the rootless Docker daemon of one node.
type Host struct {
	settings config.DockerConfig
	uid      int
	run      runFunc
	runDir   string // the user's runtime directory root; tests replace it

	mu            sync.Mutex
	setupDone     bool
	setupErr      error
	metadataErr   error
	dockerVersion string // the daemon's server version, captured once after a successful setup
}

// Prepare makes sure the Docker user exists and returns its host. It installs and
// starts nothing: the user id is needed early, to point every docker command the agent
// runs at the user's socket before any of them starts.
func Prepare(ctx context.Context, settings config.DockerConfig) (*Host, error) {
	return prepare(ctx, settings, runCommand)
}

func prepare(ctx context.Context, settings config.DockerConfig, run runFunc) (*Host, error) {
	uid, err := lookupUID(ctx, run, settings.RootlessUser)
	if err != nil {
		if out, addErr := run(ctx, nil, "useradd", "--create-home", "--shell", "/usr/sbin/nologin", settings.RootlessUser); addErr != nil {
			return nil, fmt.Errorf("create Docker user %s: %w: %s", settings.RootlessUser, addErr, tail(out))
		}
		if uid, err = lookupUID(ctx, run, settings.RootlessUser); err != nil {
			return nil, err
		}
	}
	if uid == 0 {
		return nil, fmt.Errorf("Docker user %s is root", settings.RootlessUser)
	}
	return &Host{settings: settings, uid: uid, run: run, runDir: "/run/user"}, nil
}

func lookupUID(ctx context.Context, run runFunc, user string) (int, error) {
	out, err := run(ctx, nil, "id", "-u", user)
	if err != nil {
		return 0, fmt.Errorf("look up Docker user %s: %w", user, err)
	}
	uid, err := strconv.Atoi(strings.TrimSpace(string(out)))
	if err != nil {
		return 0, fmt.Errorf("Docker user %s has a non-numeric id %q", user, strings.TrimSpace(string(out)))
	}
	return uid, nil
}

// UID is the VM user id that owns the daemon. Container root maps to it.
func (h *Host) UID() int { return h.uid }

// RuntimeDir is the user's runtime directory, where the socket lives.
func (h *Host) RuntimeDir() string { return filepath.Join(h.runDir, strconv.Itoa(h.uid)) }

// SocketPath is the daemon's socket.
func (h *Host) SocketPath() string { return filepath.Join(h.RuntimeDir(), "docker.sock") }

// DockerHost is the DOCKER_HOST value for the daemon.
func (h *Host) DockerHost() string { return "unix://" + h.SocketPath() }

// ChildPID is a process inside RootlessKit's network namespace, where the daemon's
// bridge and every container address live. The VM's own namespace cannot reach them.
func (h *Host) ChildPID() (int, error) {
	raw, err := os.ReadFile(filepath.Join(h.RuntimeDir(), "dockerd-rootless", "child_pid"))
	if err != nil {
		return 0, fmt.Errorf("read RootlessKit child pid: %w", err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || pid <= 1 {
		return 0, fmt.Errorf("RootlessKit child pid is not a process id: %q", strings.TrimSpace(string(raw)))
	}
	return pid, nil
}

// Setup installs, configures and starts the user's daemon and stops root's. It is
// idempotent and does not restart a daemon whose configuration did not change, so it
// runs on every agent start. A failure is kept and reported until the agent restarts.
func (h *Host) Setup(ctx context.Context) error {
	out, err := h.run(ctx, setupScript, "bash", "-s", "--",
		h.settings.RootlessUser, h.settings.RootlessNetwork, h.settings.WorkloadSlice,
		h.settings.DockerVersion, h.settings.ContainerdVersion)
	if err != nil {
		err = fmt.Errorf("rootless Docker setup failed: %w: %s", err, tail(out))
	}
	// Read the daemon's own server version once, after it is up, so the control plane can
	// store what actually runs on the node (setup.sh has already verified and failed the
	// node closed on a version mismatch). A failed read is not fatal: it only leaves the
	// reported version empty.
	var version string
	if err == nil {
		version = h.serverVersion(ctx)
	}
	h.mu.Lock()
	h.setupDone = true
	h.setupErr = err
	h.dockerVersion = version
	h.mu.Unlock()
	return err
}

// serverVersion asks the daemon for its server version through its socket. It returns an
// empty string (and logs) when the daemon cannot be reached or gives no version.
func (h *Host) serverVersion(ctx context.Context) string {
	out, err := h.run(ctx, nil, "docker", "-H", h.DockerHost(), "version", "--format", "{{.Server.Version}}")
	if err != nil {
		slog.Warn("rootless docker: could not read server version", "error", err)
		return ""
	}
	return strings.TrimSpace(string(out))
}

func (h *Host) metadataRule() []string {
	return []string{"OUTPUT", "-m", "owner", "--uid-owner", strconv.Itoa(h.uid), "-d", metadataAddress, "-j", "DROP"}
}

// EnsureMetadataBlock adds the rule that drops the Docker user's traffic to the metadata
// service, then checks that it is there. Root's Docker filters containers in its
// DOCKER-USER chain; the user's containers reach the network through the user's own
// processes, so the rule matches that user instead. A failure is kept for reporting:
// the node must not take workspaces without the block.
func (h *Host) EnsureMetadataBlock(ctx context.Context) error {
	err := h.ensureMetadataBlock(ctx)
	h.mu.Lock()
	h.metadataErr = err
	h.mu.Unlock()
	return err
}

func (h *Host) ensureMetadataBlock(ctx context.Context) error {
	rule := h.metadataRule()
	check := append([]string{"-w", "-C"}, rule...)
	if _, err := h.run(ctx, nil, "iptables", check...); err == nil {
		return nil
	}
	insert := append([]string{"-w", "-I"}, rule[0], "1")
	insert = append(insert, rule[1:]...)
	if out, err := h.run(ctx, nil, "iptables", insert...); err != nil {
		return fmt.Errorf("add metadata block for uid %d: %w: %s", h.uid, err, tail(out))
	}
	if out, err := h.run(ctx, nil, "iptables", check...); err != nil {
		return fmt.Errorf("metadata block for uid %d missing after adding it: %w: %s", h.uid, err, tail(out))
	}
	slog.Info("rootless docker: metadata block in place", "uid", h.uid)
	return nil
}

// Report returns the mode and any problem for the node's heartbeat and ready
// callbacks. Before setup has run it returns an empty mode, which the control plane
// reads as "not reported yet". Each call re-checks the metadata rule and puts it back
// if something removed it, so a node whose block cannot be kept reports a problem.
func (h *Host) Report(ctx context.Context) (mode, problem, version string) {
	h.mu.Lock()
	done, setupErr, dockerVersion := h.setupDone, h.setupErr, h.dockerVersion
	h.mu.Unlock()
	if !done {
		return "", "", ""
	}
	if setupErr != nil {
		return Mode, clip(setupErr.Error()), ""
	}
	checkCtx, cancel := context.WithTimeout(ctx, h.metadataCheckTimeout())
	defer cancel()
	if err := h.EnsureMetadataBlock(checkCtx); err != nil {
		return Mode, clip(err.Error()), dockerVersion
	}
	return Mode, "", dockerVersion
}

func (h *Host) metadataCheckTimeout() time.Duration {
	if h.settings.MetadataCheckTimeout > 0 {
		return h.settings.MetadataCheckTimeout
	}
	return config.DefaultMetadataCheckTimeout
}

// RootReporter reports root's daemon, for workspace nodes created with the switch off.
type RootReporter struct{}

// Report returns root's mode. It reports no version: the root path is unchanged and does
// not pin or verify a Docker version.
func (RootReporter) Report(context.Context) (mode, problem, version string) { return "root", "", "" }

func tail(out []byte) string {
	s := strings.TrimSpace(string(out))
	if len(s) > maxProblemLength {
		s = "..." + s[len(s)-maxProblemLength:]
	}
	return s
}

func clip(s string) string {
	if len(s) > maxProblemLength {
		return s[:maxProblemLength]
	}
	return s
}

// Unavailable stands in for a Host the agent could not prepare (for example, the
// Docker user could not be created). It fails setup with that error and reports it, so
// the node never reports ready and the control plane records why.
type Unavailable struct{ Err error }

// Setup returns the preparation error.
func (u Unavailable) Setup(context.Context) error { return u.Err }

// EnsureMetadataBlock returns the preparation error.
func (u Unavailable) EnsureMetadataBlock(context.Context) error { return u.Err }

// Report returns the rootless mode with the preparation error as its problem.
func (u Unavailable) Report(context.Context) (mode, problem, version string) {
	return Mode, clip(fmt.Sprintf("rootless Docker unavailable: %v", u.Err)), ""
}
