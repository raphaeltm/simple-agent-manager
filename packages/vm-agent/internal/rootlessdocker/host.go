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

// metadataAddresses are the cloud metadata services that hold node credentials:
// 169.254.169.254 on Hetzner, GCP, DigitalOcean, Vultr, UpCloud and OpenStack
// (Infomaniak), and 169.254.42.42 on Scaleway. Containers of the Docker user must never
// reach them. They are destinations the firewall blocks, not addresses this package
// connects to.
var metadataAddresses = []string{"169.254.169.254", "169.254.42.42"} // NOSONAR: blocked destinations, never dialled

// metadataAddressV6 is GCE's IPv6 metadata address, blocked the same way on a VM that
// has IPv6. Hetzner has no IPv6 metadata address.
const metadataAddressV6 = "fd20:ce::254" // NOSONAR: blocked destination, never dialled

// Files the metadata rules are derived from; tests replace them.
const (
	defaultSubuidFile = "/etc/subuid"
	defaultInet6File  = "/proc/net/if_inet6"
)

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
	// subuidFile and inet6File are read for the metadata rules; tests replace them.
	subuidFile string
	inet6File  string

	mu            sync.Mutex
	setupDone     bool
	setupErr      error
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
	return &Host{
		settings: settings, uid: uid, run: run, runDir: "/run/user",
		subuidFile: defaultSubuidFile, inet6File: defaultInet6File,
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
	// Read the daemon's own server version once, after it is up, so the control plane can
	// store what actually runs on the node (setup.sh has already verified and failed the
	// node closed on a version mismatch). A failed read is not fatal: it only leaves the
	// reported version empty.
	var version string
	if err == nil {
		if v, verErr := h.serverVersion(ctx); verErr == nil {
			version = v
		} else {
			slog.Warn("rootless docker: could not read server version", "error", verErr)
		}
	}
	h.mu.Lock()
	h.setupDone = true
	h.setupErr = err
	h.dockerVersion = version
	h.mu.Unlock()
	return err
}

// serverVersion asks the daemon for its server version through its socket. An error
// means the daemon did not answer.
func (h *Host) serverVersion(ctx context.Context) (string, error) {
	out, err := h.run(ctx, nil, "docker", "-H", h.DockerHost(), "version", "--format", "{{.Server.Version}}")
	if err != nil {
		return "", fmt.Errorf("%w: %s", err, tail(out))
	}
	return strings.TrimSpace(string(out)), nil
}

// metadataRule is one firewall rule of the metadata block: the binary (iptables or
// ip6tables) and the rule after the chain.
type metadataRule struct {
	bin   string
	owner string
	addr  string
}

func (r metadataRule) spec() []string {
	return []string{"-m", "owner", "--uid-owner", r.owner, "-d", r.addr, "-j", "DROP"}
}

// metadataRules matches the Docker user and its subordinate id range: a process of the
// Docker user can take those ids in a user namespace outside RootlessKit, and its
// sockets then carry them. IPv6 rules are added only on a VM with IPv6. Keep in step
// with the generated block script in setup.sh.
func (h *Host) metadataRules() ([]metadataRule, error) {
	subuids, err := h.subuidRange()
	if err != nil {
		return nil, err
	}
	_, statErr := os.Stat(h.inet6File)
	ipv6 := statErr == nil
	var rules []metadataRule
	for _, owner := range []string{strconv.Itoa(h.uid), subuids} {
		for _, addr := range metadataAddresses {
			rules = append(rules, metadataRule{bin: "iptables", owner: owner, addr: addr})
		}
		if ipv6 {
			rules = append(rules, metadataRule{bin: "ip6tables", owner: owner, addr: metadataAddressV6})
		}
	}
	return rules, nil
}

// subuidRange is the Docker user's subordinate uid range as an iptables owner range.
func (h *Host) subuidRange() (string, error) {
	raw, err := os.ReadFile(h.subuidFile)
	if err != nil {
		return "", fmt.Errorf("read subordinate uid ranges: %w", err)
	}
	uid := strconv.Itoa(h.uid)
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Split(strings.TrimSpace(line), ":")
		if len(fields) != 3 || (fields[0] != h.settings.RootlessUser && fields[0] != uid) {
			continue
		}
		start, startErr := strconv.Atoi(fields[1])
		count, countErr := strconv.Atoi(fields[2])
		if startErr != nil || countErr != nil || start <= 0 || count <= 0 {
			return "", fmt.Errorf("subordinate uid range for %s is malformed", h.settings.RootlessUser)
		}
		return fmt.Sprintf("%d-%d", start, start+count-1), nil
	}
	return "", fmt.Errorf("no subordinate uid range for %s", h.settings.RootlessUser)
}

// EnsureMetadataBlock adds the rules that drop the Docker user's traffic to the metadata
// service, then checks that they are there. Root's Docker filters containers in its
// DOCKER-USER chain; the user's containers reach the network through the user's own
// processes, so the rules match that user instead. A failure is returned for
// reporting: the node must not take workspaces without the block.
func (h *Host) EnsureMetadataBlock(ctx context.Context) error {
	rules, err := h.metadataRules()
	if err != nil {
		return fmt.Errorf("metadata block: %w", err)
	}
	for _, rule := range rules {
		if err := h.ensureRule(ctx, rule); err != nil {
			return err
		}
	}
	return nil
}

func (h *Host) ensureRule(ctx context.Context, rule metadataRule) error {
	check := append([]string{"-w", "-C", "OUTPUT"}, rule.spec()...)
	if _, err := h.run(ctx, nil, rule.bin, check...); err == nil {
		return nil
	}
	insert := append([]string{"-w", "-I", "OUTPUT", "1"}, rule.spec()...)
	if out, err := h.run(ctx, nil, rule.bin, insert...); err != nil {
		return fmt.Errorf("add metadata block for uid %s (%s): %w: %s", rule.owner, rule.bin, err, tail(out))
	}
	if out, err := h.run(ctx, nil, rule.bin, check...); err != nil {
		return fmt.Errorf("metadata block for uid %s (%s) missing after adding it: %w: %s", rule.owner, rule.bin, err, tail(out))
	}
	slog.Info("rootless docker: metadata block in place", "uid", rule.owner, "family", rule.bin)
	return nil
}

// Report returns the mode and any problem for the node's heartbeat and ready
// callbacks. Before setup has run it returns an empty mode, which the control plane
// reads as "not reported yet". Each call re-checks the metadata rules and puts them
// back if something removed them, so a node whose block cannot be kept reports a
// problem, and asks the daemon for its version, so a daemon that stopped answering
// (for example after hitting its restart limit) reports a problem instead of taking
// work it cannot run.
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
	if _, err := h.serverVersion(checkCtx); err != nil {
		return Mode, clip("rootless Docker daemon is not answering: " + err.Error()), dockerVersion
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
