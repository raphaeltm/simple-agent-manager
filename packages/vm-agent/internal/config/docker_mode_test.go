package config

import (
	"strings"
	"testing"
	"time"
)

func clearDockerModeEnv(t *testing.T) {
	t.Helper()
	for _, name := range []string{"SAM_DOCKER_MODE", "SAM_ROOTLESS_DOCKER_USER", "SAM_ROOTLESS_DOCKER_NET", "SAM_WORKLOAD_SLICE", "SAM_ROOTLESS_METADATA_CHECK_TIMEOUT", "SAM_ROOTLESS_NAMESPACE_CHECK_INTERVAL", "SAM_ROOTLESS_DOCKER_VERSION", "SAM_ROOTLESS_CONTAINERD_VERSION"} {
		t.Setenv(name, "")
	}
}

func TestDockerConfigDefaultsToRootsDaemon(t *testing.T) {
	clearDockerModeEnv(t)
	d, err := loadDockerConfig()
	if err != nil {
		t.Fatal(err)
	}
	if d.Rootless() || d.Mode != "" {
		t.Fatalf("default mode = %q, want root's daemon", d.Mode)
	}
}

func TestDockerConfigRootlessDefaults(t *testing.T) {
	clearDockerModeEnv(t)
	t.Setenv("SAM_DOCKER_MODE", "rootless")
	d, err := loadDockerConfig()
	if err != nil {
		t.Fatal(err)
	}
	if !d.Rootless() || d.RootlessUser != DefaultRootlessDockerUser || d.RootlessNetwork != DefaultRootlessDockerNetwork ||
		d.WorkloadSlice != DefaultWorkloadSlice || d.MetadataCheckTimeout != DefaultMetadataCheckTimeout ||
		d.NamespaceCheckInterval != DefaultNamespaceCheckInterval ||
		d.DockerVersion != DefaultRootlessDockerVersion || d.ContainerdVersion != DefaultRootlessContainerdVersion {
		t.Fatalf("rootless defaults = %+v", d)
	}
}

func TestDockerConfigRootlessOverrides(t *testing.T) {
	clearDockerModeEnv(t)
	t.Setenv("SAM_DOCKER_MODE", "rootless")
	t.Setenv("SAM_ROOTLESS_DOCKER_USER", "dockrun")
	t.Setenv("SAM_ROOTLESS_DOCKER_NET", "pasta")
	t.Setenv("SAM_WORKLOAD_SLICE", "other.slice")
	t.Setenv("SAM_ROOTLESS_METADATA_CHECK_TIMEOUT", "2s")
	t.Setenv("SAM_ROOTLESS_NAMESPACE_CHECK_INTERVAL", "3s")
	t.Setenv("SAM_ROOTLESS_DOCKER_VERSION", "30.0.1")
	t.Setenv("SAM_ROOTLESS_CONTAINERD_VERSION", "2.5.0")
	d, err := loadDockerConfig()
	if err != nil {
		t.Fatal(err)
	}
	if d.RootlessUser != "dockrun" || d.RootlessNetwork != "pasta" || d.WorkloadSlice != "other.slice" || d.MetadataCheckTimeout != 2*time.Second ||
		d.NamespaceCheckInterval != 3*time.Second || d.DockerVersion != "30.0.1" || d.ContainerdVersion != "2.5.0" {
		t.Fatalf("overrides = %+v", d)
	}
}

func TestDockerConfigRefusesWhatItCannotRun(t *testing.T) {
	cases := map[string]map[string]string{
		// An unknown mode must not fall back to root's daemon.
		"unknown mode":       {"SAM_DOCKER_MODE": "Rootless"},
		"unknown network":    {"SAM_DOCKER_MODE": "rootless", "SAM_ROOTLESS_DOCKER_NET": "vpnkit"},
		"user with a slash":  {"SAM_DOCKER_MODE": "rootless", "SAM_ROOTLESS_DOCKER_USER": "../root"},
		"user starting 0-9":  {"SAM_DOCKER_MODE": "rootless", "SAM_ROOTLESS_DOCKER_USER": "1docker"},
		"slice without type": {"SAM_DOCKER_MODE": "rootless", "SAM_WORKLOAD_SLICE": "sam-workload"},
		"slice with a path":  {"SAM_DOCKER_MODE": "rootless", "SAM_WORKLOAD_SLICE": "a/b.slice"},
		"zero ns interval":   {"SAM_DOCKER_MODE": "rootless", "SAM_ROOTLESS_NAMESPACE_CHECK_INTERVAL": "0s"},
		// Version pins become positional arguments to setup.sh, so a shell metacharacter
		// or a non-version token must be refused before it ever reaches the script.
		"docker version with ;":      {"SAM_DOCKER_MODE": "rootless", "SAM_ROOTLESS_DOCKER_VERSION": "29.10.2; rm -rf /"},
		"docker version with $":      {"SAM_DOCKER_MODE": "rootless", "SAM_ROOTLESS_DOCKER_VERSION": "$(id)"},
		"docker version non-numeric": {"SAM_DOCKER_MODE": "rootless", "SAM_ROOTLESS_DOCKER_VERSION": "none"},
		"containerd version space":   {"SAM_DOCKER_MODE": "rootless", "SAM_ROOTLESS_CONTAINERD_VERSION": "2.4.3 2.4.4"},
	}
	for name, env := range cases {
		t.Run(name, func(t *testing.T) {
			clearDockerModeEnv(t)
			for k, v := range env {
				t.Setenv(k, v)
			}
			if _, err := loadDockerConfig(); err == nil {
				t.Fatalf("%v must be refused", env)
			}
		})
	}
}

// Rootless settings are read only on a rootless node, so a stray value cannot stop a
// root-daemon agent.
func TestDockerConfigIgnoresRootlessSettingsOnARootNode(t *testing.T) {
	clearDockerModeEnv(t)
	t.Setenv("SAM_ROOTLESS_DOCKER_NET", "vpnkit")
	if _, err := loadDockerConfig(); err != nil {
		t.Fatalf("root node refused a rootless-only setting: %v", err)
	}
}

func TestLoadCarriesDockerMode(t *testing.T) {
	clearDockerModeEnv(t)
	t.Setenv("SAM_DOCKER_MODE", "rootless")
	t.Setenv("CONTROL_PLANE_URL", "https://api.example.com")
	t.Setenv("NODE_ID", "node-1")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.Docker.Rootless() {
		t.Fatalf("Load lost the docker mode: %+v", cfg.Docker)
	}
	t.Setenv("SAM_DOCKER_MODE", "bogus")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "SAM_DOCKER_MODE") {
		t.Fatalf("Load with a bad mode: %v", err)
	}
}
