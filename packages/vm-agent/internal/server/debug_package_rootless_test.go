package server

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os/user"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

type fixedDockerModeReporter struct{ mode, problem, version string }

func (r fixedDockerModeReporter) Report(context.Context) (string, string, string) {
	return r.mode, r.problem, r.version
}

func debugPackageEntries(t *testing.T, s *Server) map[string][]byte {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	s.addRootlessDockerDiagnostics(ctx, tw)
	if err := tw.Close(); err != nil {
		t.Fatalf("close tar: %v", err)
	}
	entries := map[string][]byte{}
	tr := tar.NewReader(&buf)
	for {
		header, err := tr.Next()
		if err == io.EOF {
			return entries
		}
		if err != nil {
			t.Fatalf("read tar: %v", err)
		}
		body, err := io.ReadAll(tr)
		if err != nil {
			t.Fatalf("read %s: %v", header.Name, err)
		}
		entries[header.Name] = body
	}
}

func TestDebugPackageDescribesTheUserDaemon(t *testing.T) {
	current, err := user.Current()
	if err != nil {
		t.Skipf("no current user: %v", err)
	}
	s := &Server{config: &config.Config{Docker: config.DockerConfig{
		Mode:         config.DockerModeRootless,
		RootlessUser: current.Username,
	}}}
	s.SetDockerModeReporter(fixedDockerModeReporter{mode: "rootless", problem: "metadata block missing", version: "29.10.2"})

	entries := debugPackageEntries(t, s)

	var report map[string]string
	if err := json.Unmarshal(entries["rootless-docker-report.json"], &report); err != nil {
		t.Fatalf("report: %v (%q)", err, entries["rootless-docker-report.json"])
	}
	if report["appliedMode"] != "rootless" || report["problem"] != "metadata block missing" || report["user"] != current.Username || report["dockerVersion"] != "29.10.2" {
		t.Fatalf("report = %v", report)
	}
	// The commands may fail on a test host; their entries still carry the output or the error.
	for _, name := range []string{
		"rootless-docker-status.txt",
		"rootless-docker-firewall.txt",
		"rootless-docker-units.txt",
		"rootless-docker-journal.log",
	} {
		if _, ok := entries[name]; !ok {
			t.Errorf("debug package has no %s; entries: %v", name, debugEntryNames(entries))
		}
	}
}

func TestDebugPackageNamesAMissingDockerUser(t *testing.T) {
	s := &Server{config: &config.Config{Docker: config.DockerConfig{
		Mode:         config.DockerModeRootless,
		RootlessUser: "sam-no-such-user-for-tests",
	}}}
	entries := debugPackageEntries(t, s)
	if !bytes.Contains(entries["rootless-docker-units.txt"], []byte("sam-no-such-user-for-tests")) {
		t.Fatalf("units entry = %q", entries["rootless-docker-units.txt"])
	}
	if _, ok := entries["rootless-docker-journal.log"]; ok {
		t.Fatal("journal read for a user that does not exist")
	}
}

func TestDebugPackageAddsNothingOnRootsDaemon(t *testing.T) {
	s := &Server{config: &config.Config{}}
	s.SetDockerModeReporter(fixedDockerModeReporter{mode: "root"})
	if entries := debugPackageEntries(t, s); len(entries) != 0 {
		t.Fatalf("root daemon node added %v", debugEntryNames(entries))
	}
}

func debugEntryNames(m map[string][]byte) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}
