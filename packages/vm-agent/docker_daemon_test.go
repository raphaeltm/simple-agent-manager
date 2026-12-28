package main

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/rootlessdocker"
)

// A node created for root's daemon keeps it and reports so; nothing changes DOCKER_HOST.
func TestPrepareDockerDaemonKeepsRootsDaemonWhenNotRootless(t *testing.T) {
	t.Setenv("DOCKER_HOST", "")
	cfg := &config.Config{}
	rootless, reporter, network := prepareDockerDaemon(cfg)
	if rootless != nil || network != nil {
		t.Fatalf("root node got rootless=%v network=%v", rootless, network)
	}
	if mode, problem, _ := reporter.Report(context.Background()); mode != "root" || problem != "" {
		t.Fatalf("Report = (%q, %q), want root with no problem", mode, problem)
	}
	if got := os.Getenv("DOCKER_HOST"); got != "" {
		t.Fatalf("DOCKER_HOST = %q, want unchanged", got)
	}
}

// When the Docker user cannot be prepared, docker commands must not fall through to
// root's daemon: DOCKER_HOST names a socket that does not exist, and the node reports
// the failure so it takes no work.
func TestUnavailableDockerDaemonFailsClosed(t *testing.T) {
	t.Setenv("DOCKER_HOST", "")
	rootless, reporter, network := unavailableDockerDaemon(errors.New("useradd: cannot lock /etc/passwd"))
	if got := os.Getenv("DOCKER_HOST"); got != unavailableDockerHost {
		t.Fatalf("DOCKER_HOST = %q, want %q", got, unavailableDockerHost)
	}
	if _, err := os.Stat(strings.TrimPrefix(unavailableDockerHost, "unix://")); err == nil {
		t.Fatal("the unavailable socket path must not exist")
	}
	if network != nil {
		t.Fatal("an unavailable daemon has no workspace network")
	}
	if err := rootless.Setup(context.Background()); err == nil {
		t.Fatal("setup must fail")
	}
	mode, problem, _ := reporter.Report(context.Background())
	if mode != rootlessdocker.Mode || !strings.Contains(problem, "cannot lock") {
		t.Fatalf("Report = (%q, %q), want the preparation error", mode, problem)
	}
}
