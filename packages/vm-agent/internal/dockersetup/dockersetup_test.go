package dockersetup

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestParseComposeVersion(t *testing.T) {
	cases := []struct {
		in          string
		major       int
		minor       int
		ok          bool
		supports    bool
		description string
	}{
		{"2.40.3", 2, 40, true, true, "modern stable release"},
		{"v2.35.0", 2, 35, true, true, "exact minimum with v prefix"},
		{"2.34.0", 2, 34, true, false, "one minor below minimum"},
		{"v2.20.2", 2, 20, true, false, "old docker-ce base image plugin"},
		{"2.40.3-desktop.1", 2, 40, true, true, "desktop suffix"},
		{"3.0.0", 3, 0, true, true, "future major"},
		{"  2.41.0\n", 2, 41, true, true, "whitespace trimmed"},
		{"garbage", 0, 0, false, false, "unparseable"},
		{"2", 0, 0, false, false, "missing minor"},
		{"", 0, 0, false, false, "empty"},
	}
	for _, c := range cases {
		t.Run(c.description, func(t *testing.T) {
			major, minor, ok := parseComposeVersion(c.in)
			if ok != c.ok {
				t.Fatalf("parseComposeVersion(%q) ok = %v, want %v", c.in, ok, c.ok)
			}
			if !ok {
				return
			}
			if major != c.major || minor != c.minor {
				t.Fatalf("parseComposeVersion(%q) = %d.%d, want %d.%d", c.in, major, minor, c.major, c.minor)
			}
			if got := composeSupportsProvider(major, minor); got != c.supports {
				t.Fatalf("composeSupportsProvider(%d, %d) = %v, want %v", major, minor, got, c.supports)
			}
		})
	}
}

func TestComposeSupportsProviderGate(t *testing.T) {
	// The gate exists specifically to admit Docker Model Runner `provider:`
	// services, which require compose v2.35+. Below that, `docker compose config`
	// rejects the schema with "Additional property provider is not allowed".
	if composeSupportsProvider(2, minComposeMinor-1) {
		t.Fatalf("expected 2.%d to be unsupported", minComposeMinor-1)
	}
	if !composeSupportsProvider(2, minComposeMinor) {
		t.Fatalf("expected 2.%d to be supported", minComposeMinor)
	}
}

func TestTargetComposeVersionDefault(t *testing.T) {
	t.Setenv("SAM_DOCKER_COMPOSE_VERSION", "")
	if got := targetComposeVersion(); got != defaultComposeVersion {
		t.Fatalf("targetComposeVersion() = %q, want default %q", got, defaultComposeVersion)
	}
	// The default must itself satisfy the provider gate, otherwise the upgrade
	// step would install a plugin that still fails validation.
	major, minor, ok := parseComposeVersion(defaultComposeVersion)
	if !ok || !composeSupportsProvider(major, minor) {
		t.Fatalf("defaultComposeVersion %q does not satisfy the provider gate", defaultComposeVersion)
	}
}

func TestTargetComposeVersionOverride(t *testing.T) {
	t.Setenv("SAM_DOCKER_COMPOSE_VERSION", "v2.50.0")
	if got := targetComposeVersion(); got != "v2.50.0" {
		t.Fatalf("targetComposeVersion() = %q, want override v2.50.0", got)
	}
}

func TestTargetModelPluginVersionDefault(t *testing.T) {
	// Unset means "install the latest available" — an empty pin string.
	t.Setenv("SAM_DOCKER_MODEL_VERSION", "")
	if got := targetModelPluginVersion(); got != "" {
		t.Fatalf("targetModelPluginVersion() = %q, want empty (latest)", got)
	}
}

func TestTargetModelPluginVersionOverride(t *testing.T) {
	// An override pins the apt package version for reproducible builds.
	t.Setenv("SAM_DOCKER_MODEL_VERSION", "0.1.36")
	if got := targetModelPluginVersion(); got != "0.1.36" {
		t.Fatalf("targetModelPluginVersion() = %q, want override 0.1.36", got)
	}
}

func TestComposeArchSupported(t *testing.T) {
	// The provisioner only runs on the architectures we provision (amd64/arm64).
	switch runtime.GOARCH {
	case "amd64":
		if got := composeArch(); got != "x86_64" {
			t.Fatalf("composeArch() = %q, want x86_64", got)
		}
	case "arm64":
		if got := composeArch(); got != "aarch64" {
			t.Fatalf("composeArch() = %q, want aarch64", got)
		}
	}
}

// fakeHost puts a docker, dpkg-query, apt-cache and apt-get on PATH. docker has buildx once the
// buildx file exists, and apt-get creates that file. dpkg stays real, for its version comparison.
func fakeHost(t *testing.T, dockerPackage string, hasBuildx bool, candidate string) (aptLog string) {
	t.Helper()
	dir := t.TempDir()
	aptLog = filepath.Join(dir, "apt.log")
	plugin := filepath.Join(dir, "buildx")
	if hasBuildx {
		writeFile(t, plugin, "")
	}
	writeFile(t, filepath.Join(dir, "apt-get"), fmt.Sprintf("#!/bin/sh\necho \"$@\" >> %s\n: > %s\n", aptLog, plugin))
	writeFile(t, filepath.Join(dir, "apt-cache"), fmt.Sprintf(
		"#!/bin/sh\n[ -z %[1]q ] || printf 'docker-buildx:\\n  Candidate: %%s\\n' %[1]q\n", candidate))
	writeFile(t, filepath.Join(dir, "docker"), fmt.Sprintf("#!/bin/sh\n[ \"$1\" = buildx ] && [ -e %s ]\n", plugin))
	writeFile(t, filepath.Join(dir, "dpkg-query"), fmt.Sprintf(
		"#!/bin/sh\nfor last; do :; done\n[ \"$last\" = %q ] && printf installed\n", dockerPackage))
	t.Setenv("SAM_DOCKER_CLI_PATH", "")
	t.Setenv("PATH", dir+":/usr/bin:/bin")
	return aptLog
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
}

func TestEnsureBuildx(t *testing.T) {
	if _, err := exec.LookPath("dpkg"); err != nil {
		t.Skip("needs dpkg to compare versions")
	}
	const current = "0.30.1-0ubuntu1~24.04.2"
	cases := []struct {
		name          string
		dockerPackage string
		hasBuildx     bool
		candidate     string
		wantInstall   bool
		wantErr       bool
	}{
		{"docker.io without buildx gets it", "docker.io", false, current, true, false},
		{"an installed plugin is left alone", "docker.io", true, current, false, false},
		{"another Docker package is never replaced", "docker-ce", false, current, false, true},
		{"a plugin too old for compose is not installed", "docker.io", false, "0.13.1+ds1-3", false, true},
		{"a distribution without the package reports it", "docker.io", false, "", false, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			aptLog := fakeHost(t, c.dockerPackage, c.hasBuildx, c.candidate)
			if err := EnsureBuildx(context.Background()); (err != nil) != c.wantErr {
				t.Fatalf("EnsureBuildx() = %v, want error %v", err, c.wantErr)
			}
			log, _ := os.ReadFile(aptLog)
			if installed := strings.Contains(string(log), "install -y -qq docker-buildx"); installed != c.wantInstall {
				t.Fatalf("apt-get calls = %q, want install %v", log, c.wantInstall)
			}
		})
	}
}
