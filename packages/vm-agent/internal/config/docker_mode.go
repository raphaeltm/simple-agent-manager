package config

import (
	"fmt"
	"os"
	"strings"
	"time"
)

// DockerModeRootless runs workspaces on a Docker daemon owned by an ordinary VM user.
const DockerModeRootless = "rootless"

// Defaults for the rootless daemon. Configurable per constitution principle XI.
const (
	DefaultRootlessDockerUser     = "sam-docker"
	DefaultRootlessDockerNetwork  = "slirp4netns"
	DefaultWorkloadSlice          = "sam-workload.slice"
	DefaultMetadataCheckTimeout   = 5 * time.Second
	DefaultNamespaceCheckInterval = 10 * time.Second
	// DefaultDaemonCheckFailures is how many heartbeats in a row the rootless daemon must
	// fail to answer before the node reports it as a problem, so one slow answer does
	// not take the node out of placement (env: SAM_ROOTLESS_DAEMON_CHECK_FAILURES).
	DefaultDaemonCheckFailures = 3
	// DefaultRootlessDockerVersion pins the upstream docker-ce / docker-ce-cli /
	// docker-ce-rootless-extras version the rootless daemon installs from Docker's apt
	// repository. An unpinned stable channel would let an upstream release change or
	// break every new rootless node with no SAM change, so setup installs this exact
	// version and fails closed on a mismatch (env: SAM_ROOTLESS_DOCKER_VERSION).
	DefaultRootlessDockerVersion = "29.10.2"
	// DefaultRootlessContainerdVersion pins the containerd.io version installed with it.
	// containerd.io has its own release cadence; docker-ce 29.10.2 depends on
	// containerd.io >= 2.1.5 (env: SAM_ROOTLESS_CONTAINERD_VERSION).
	DefaultRootlessContainerdVersion = "2.4.3"
)

// DockerConfig says which Docker daemon this node's workspaces run on.
//
// The zero value means root's daemon, which is what every node created before the
// switch existed gets, and every node created with the switch off.
type DockerConfig struct {
	// Mode is "" (root's daemon) or DockerModeRootless (env: SAM_DOCKER_MODE). The control
	// plane writes it into the agent's unit when it creates the node.
	Mode string
	// RootlessUser owns the rootless daemon (env: SAM_ROOTLESS_DOCKER_USER, default sam-docker).
	RootlessUser string
	// RootlessNetwork is the user-mode network helper: slirp4netns or pasta
	// (env: SAM_ROOTLESS_DOCKER_NET, default slirp4netns). pasta broke HTTPS from containers on
	// a 1460-MTU GCP host in testing (2026-12-28); slirp4netns did not and pulled as fast.
	RootlessNetwork string
	// WorkloadSlice is the slice whose memory cap and CPU weight the rootless daemon's user
	// slice copies (env: SAM_WORKLOAD_SLICE, default sam-workload.slice).
	WorkloadSlice string
	// MetadataCheckTimeout bounds one check of the metadata block
	// (env: SAM_ROOTLESS_METADATA_CHECK_TIMEOUT, default 5s).
	MetadataCheckTimeout time.Duration
	// DockerVersion is the exact upstream docker-ce version the rootless daemon installs
	// and verifies (env: SAM_ROOTLESS_DOCKER_VERSION, default DefaultRootlessDockerVersion).
	DockerVersion string
	// ContainerdVersion is the exact containerd.io version installed with it
	// (env: SAM_ROOTLESS_CONTAINERD_VERSION, default DefaultRootlessContainerdVersion).
	ContainerdVersion string
	// NamespaceCheckInterval is how often the agent checks that its git credential
	// listener is still in the daemon's current network namespace, which a daemon restart
	// replaces (env: SAM_ROOTLESS_NAMESPACE_CHECK_INTERVAL, default 10s).
	NamespaceCheckInterval time.Duration
	// DaemonCheckFailures is how many checks in a row the daemon must fail to answer
	// before it is reported as a problem (env: SAM_ROOTLESS_DAEMON_CHECK_FAILURES,
	// default 3). A missing metadata block is reported at once, never debounced.
	DaemonCheckFailures int
}

// Rootless reports whether this node runs workspaces on the user-owned daemon.
func (d DockerConfig) Rootless() bool {
	return d.Mode == DockerModeRootless
}

func loadDockerConfig() (DockerConfig, error) {
	d := DockerConfig{
		Mode:                   strings.TrimSpace(os.Getenv("SAM_DOCKER_MODE")),
		RootlessUser:           getEnv("SAM_ROOTLESS_DOCKER_USER", DefaultRootlessDockerUser),
		RootlessNetwork:        getEnv("SAM_ROOTLESS_DOCKER_NET", DefaultRootlessDockerNetwork),
		WorkloadSlice:          getEnv("SAM_WORKLOAD_SLICE", DefaultWorkloadSlice),
		MetadataCheckTimeout:   getEnvDuration("SAM_ROOTLESS_METADATA_CHECK_TIMEOUT", DefaultMetadataCheckTimeout),
		NamespaceCheckInterval: getEnvDuration("SAM_ROOTLESS_NAMESPACE_CHECK_INTERVAL", DefaultNamespaceCheckInterval),
		DaemonCheckFailures:    getEnvInt("SAM_ROOTLESS_DAEMON_CHECK_FAILURES", DefaultDaemonCheckFailures),
		DockerVersion:          getEnv("SAM_ROOTLESS_DOCKER_VERSION", DefaultRootlessDockerVersion),
		ContainerdVersion:      getEnv("SAM_ROOTLESS_CONTAINERD_VERSION", DefaultRootlessContainerdVersion),
	}
	// An unknown mode must not quietly fall back to root's daemon: the control plane
	// recorded something this agent does not understand.
	if d.Mode != "" && d.Mode != DockerModeRootless {
		return d, fmt.Errorf("SAM_DOCKER_MODE must be empty or %q, got %q", DockerModeRootless, d.Mode)
	}
	// The rootless settings matter only on a rootless node; a stray value elsewhere
	// must not stop a root-daemon agent from starting.
	if !d.Rootless() {
		return d, nil
	}
	if d.RootlessNetwork != "slirp4netns" && d.RootlessNetwork != "pasta" {
		return d, fmt.Errorf("SAM_ROOTLESS_DOCKER_NET must be slirp4netns or pasta, got %q", d.RootlessNetwork)
	}
	if !validUnixName(d.RootlessUser) {
		return d, fmt.Errorf("SAM_ROOTLESS_DOCKER_USER is not a valid user name: %q", d.RootlessUser)
	}
	if d.NamespaceCheckInterval <= 0 {
		return d, fmt.Errorf("SAM_ROOTLESS_NAMESPACE_CHECK_INTERVAL must be positive, got %s", d.NamespaceCheckInterval)
	}
	if !strings.HasSuffix(d.WorkloadSlice, ".slice") || strings.ContainsAny(d.WorkloadSlice, "/ \t") {
		return d, fmt.Errorf("SAM_WORKLOAD_SLICE must name a systemd slice, got %q", d.WorkloadSlice)
	}
	// The version pins are passed as positional arguments to setup.sh and matched against
	// apt version strings, so reject anything that is not a plain version token.
	if !validVersionPin(d.DockerVersion) {
		return d, fmt.Errorf("SAM_ROOTLESS_DOCKER_VERSION is not a valid version: %q", d.DockerVersion)
	}
	if !validVersionPin(d.ContainerdVersion) {
		return d, fmt.Errorf("SAM_ROOTLESS_CONTAINERD_VERSION is not a valid version: %q", d.ContainerdVersion)
	}
	return d, nil
}

// validVersionPin accepts a plain upstream version token (digits, letters and the
// punctuation Debian versions use) and nothing a shell or awk pattern could act on.
func validVersionPin(v string) bool {
	if v == "" || len(v) > 64 {
		return false
	}
	if v[0] < '0' || v[0] > '9' {
		return false
	}
	for _, r := range v {
		switch {
		case r >= '0' && r <= '9', r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z':
		case r == '.' || r == '+' || r == '~' || r == '-' || r == '_':
		default:
			return false
		}
	}
	return true
}

func validUnixName(name string) bool {
	if name == "" || len(name) > 32 {
		return false
	}
	for i, r := range name {
		switch {
		case r >= 'a' && r <= 'z', r == '_':
		case i > 0 && (r >= '0' && r <= '9' || r == '-'):
		default:
			return false
		}
	}
	return true
}
