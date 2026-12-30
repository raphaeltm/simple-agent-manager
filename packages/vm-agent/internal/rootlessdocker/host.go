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

// MetadataBlockScript is the script setup.sh generates that adds and checks the firewall
// rules keeping the Docker user's traffic away from the cloud metadata service. The
// boot unit and the agent run the same script, so the rules have one implementation.
const MetadataBlockScript = "/usr/local/lib/sam/sam-docker-metadata-block.sh"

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
	// blockScript is MetadataBlockScript; tests replace it.
	blockScript string

	mu        sync.Mutex
	setupDone bool
	setupErr  error
	// daemonFailures counts the checks in a row the daemon did not answer.
	daemonFailures int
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
	return &Host{
		settings: settings, uid: uid, run: run, runDir: "/run/user",
		blockScript: MetadataBlockScript,
	}, nil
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
	h.mu.Lock()
	h.setupDone = true
	h.setupErr = err
	h.mu.Unlock()
	return err
}

// pingDaemon asks the daemon for its server version through its socket. An error
// means the daemon did not answer.
func (h *Host) pingDaemon(ctx context.Context) error {
	out, err := h.run(ctx, nil, "docker", "-H", h.DockerHost(), "version", "--format", "{{.Server.Version}}")
	if err != nil {
		return fmt.Errorf("%w: %s", err, tail(out))
	}
	return nil
}

// EnsureMetadataBlock runs the block script setup.sh generated: it adds any missing rule
// that drops the Docker user's traffic to the metadata service, then checks that every
// rule is there. Root's Docker filters containers in its DOCKER-USER chain; the user's
// containers reach the network through the user's own processes, so the rules match
// that user and its subordinate id range instead. A failure is returned for reporting:
// the node must not take workspaces without the block.
func (h *Host) EnsureMetadataBlock(ctx context.Context) error {
	if out, err := h.run(ctx, nil, h.blockScript); err != nil {
		return fmt.Errorf("metadata block: %w: %s", err, tail(out))
	}
	return nil
}

// Report returns the mode and any problem for the node's heartbeat and ready
// callbacks. Before setup has run it returns an empty mode, which the control plane
// reads as "not reported yet". Each call re-checks the metadata rules and puts them
// back if something removed them, so a node whose block cannot be kept reports a
// problem at once. It also asks the daemon to answer, and reports a daemon that has not
// answered for DaemonCheckFailures checks in a row (for example after hitting its
// restart limit), so the node stops taking work it cannot run without one slow answer
// taking it out of placement.
func (h *Host) Report(ctx context.Context) (mode, problem string) {
	h.mu.Lock()
	done, setupErr := h.setupDone, h.setupErr
	h.mu.Unlock()
	if !done {
		return "", ""
	}
	if setupErr != nil {
		return Mode, clip(setupErr.Error())
	}
	checkCtx, cancel := context.WithTimeout(ctx, h.metadataCheckTimeout())
	defer cancel()
	if err := h.EnsureMetadataBlock(checkCtx); err != nil {
		return Mode, clip(err.Error())
	}
	pingErr := h.pingDaemon(checkCtx)
	h.mu.Lock()
	if pingErr == nil {
		h.daemonFailures = 0
	} else {
		h.daemonFailures++
	}
	failures := h.daemonFailures
	h.mu.Unlock()
	if pingErr != nil {
		if failures >= h.daemonCheckFailures() {
			return Mode, clip(fmt.Sprintf("rootless Docker daemon has not answered %d checks in a row: %v", failures, pingErr))
		}
		slog.Warn("rootless docker: daemon did not answer", "failuresInARow", failures, "error", pingErr)
	}
	return Mode, ""
}

func (h *Host) daemonCheckFailures() int {
	if h.settings.DaemonCheckFailures > 0 {
		return h.settings.DaemonCheckFailures
	}
	return config.DefaultDaemonCheckFailures
}

func (h *Host) metadataCheckTimeout() time.Duration {
	if h.settings.MetadataCheckTimeout > 0 {
		return h.settings.MetadataCheckTimeout
	}
	return config.DefaultMetadataCheckTimeout
}

// RootReporter reports root's daemon, for workspace nodes created with the switch off.
type RootReporter struct{}

// Report returns root's mode.
func (RootReporter) Report(context.Context) (mode, problem string) { return "root", "" }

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
func (u Unavailable) Report(context.Context) (mode, problem string) {
	return Mode, clip(fmt.Sprintf("rootless Docker unavailable: %v", u.Err))
}
