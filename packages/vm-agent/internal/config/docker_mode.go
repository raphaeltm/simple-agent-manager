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
	// NamespaceCheckInterval is how often the agent checks that its git credential
	// listener is still in the daemon's current network namespace, which a daemon restart
	// replaces (env: SAM_ROOTLESS_NAMESPACE_CHECK_INTERVAL, default 10s).
	NamespaceCheckInterval time.Duration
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
	return d, nil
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
