package provision

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
)

// stepLog records which host steps Run took, in order.
type stepLog struct {
	mu    sync.Mutex
	steps []string
}

func (l *stepLog) add(name string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.steps = append(l.steps, name)
}

func (l *stepLog) has(name string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, s := range l.steps {
		if s == name {
			return true
		}
	}
	return false
}

func (l *stepLog) index(name string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	for i, s := range l.steps {
		if s == name {
			return i
		}
	}
	return -1
}

func recordingSteps(log *stepLog, fail map[string]error) hostSteps {
	ctxStep := func(name string) func(context.Context) error {
		return func(context.Context) error { log.add(name); return fail[name] }
	}
	plainStep := func(name string) func() error {
		return func() error { log.add(name); return fail[name] }
	}
	return hostSteps{
		packages:      ctxStep("packages"),
		installDocker: ctxStep("install-root-docker"),
		buildx:        ctxStep("buildx"),
		compose:       ctxStep("compose"),
		modelRunner:   ctxStep("model-runner"),
		firewall: func(context.Context, string, string) error {
			log.add("firewall")
			return fail["firewall"]
		},
		tlsPermissions:       plainStep("tls"),
		nodeJS:               ctxStep("nodejs"),
		devcontainerCLI:      ctxStep("devcontainer-cli"),
		pullBaseImage:        ctxStep("image-prepull"),
		journald:             plainStep("journald"),
		restartDocker:        ctxStep("restart-root-docker"),
		metadataBlockService: ctxStep("root-metadata-service"),
	}
}

type fakeRootless struct {
	log         *stepLog
	setupErr    error
	metadataErr error
}

func (f *fakeRootless) Setup(context.Context) error {
	f.log.add("rootless-setup")
	return f.setupErr
}

func (f *fakeRootless) EnsureMetadataBlock(context.Context) error {
	f.log.add("rootless-metadata-block")
	return f.metadataErr
}

func stepStatus(t *testing.T, st *Status, name string) string {
	t.Helper()
	for _, s := range st.GetStatus().Steps {
		if s.Name == name {
			return s.Status
		}
	}
	t.Fatalf("no step %q", name)
	return ""
}

func TestRunRootlessUsesTheUserDaemonInsteadOfRoots(t *testing.T) {
	log := &stepLog{}
	rootless := &fakeRootless{log: log}
	status, err := run(context.Background(), Config{SkipFirewall: true, Rootless: rootless}, nil, recordingSteps(log, nil))
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if status.Phase != "completed" {
		t.Fatalf("phase = %q", status.Phase)
	}
	// The rootless setup installs its own pinned plugins; the root plugin steps must not
	// touch its packages or apt sources.
	for _, rootOnly := range []string{"install-root-docker", "restart-root-docker", "root-metadata-service", "buildx", "compose", "model-runner"} {
		if log.has(rootOnly) {
			t.Fatalf("rootless node ran root daemon step %q: %v", rootOnly, log.steps)
		}
	}
	for _, want := range []string{"rootless-setup", "rootless-metadata-block", "image-prepull", "devcontainer-cli"} {
		if !log.has(want) {
			t.Fatalf("missing step %q: %v", want, log.steps)
		}
	}
	// Docker commands in later steps need the user's daemon up.
	if log.index("rootless-setup") > log.index("image-prepull") {
		t.Fatalf("setup must come before steps that use docker: %v", log.steps)
	}
	for _, step := range []string{"docker-restart", stepBuildx, stepCompose, stepModelRunner} {
		if got := stepStatus(t, status, step); got != "skipped" {
			t.Fatalf("%s = %q, want skipped", step, got)
		}
	}
	if got := stepStatus(t, status, "metadata-block"); got != "completed" {
		t.Fatalf("metadata-block = %q, want completed", got)
	}
}

func TestRunRootlessSetupFailureStopsProvisioning(t *testing.T) {
	log := &stepLog{}
	rootless := &fakeRootless{log: log, setupErr: errors.New("rootless Docker did not answer")}
	status, err := run(context.Background(), Config{SkipFirewall: true, Rootless: rootless}, nil, recordingSteps(log, nil))
	if err == nil || !strings.Contains(err.Error(), "rootless Docker did not answer") {
		t.Fatalf("err = %v", err)
	}
	if status.Phase != "failed" || log.has("devcontainer-cli") || log.has("rootless-metadata-block") {
		t.Fatalf("phase %q, steps %v", status.Phase, log.steps)
	}
}

// A node that cannot keep containers away from the metadata service must not finish
// provisioning, so it never reports ready and never takes a workspace.
func TestRunRootlessMetadataBlockFailureFailsClosed(t *testing.T) {
	log := &stepLog{}
	rootless := &fakeRootless{log: log, metadataErr: errors.New("iptables: permission denied")}
	status, err := run(context.Background(), Config{SkipFirewall: true, Rootless: rootless}, nil, recordingSteps(log, nil))
	if err == nil || !strings.Contains(err.Error(), "metadata block") {
		t.Fatalf("err = %v", err)
	}
	if status.Phase != "failed" || !strings.Contains(status.Error, "permission denied") {
		t.Fatalf("phase %q error %q", status.Phase, status.Error)
	}
	if got := stepStatus(t, status, "metadata-block"); got != "failed" {
		t.Fatalf("metadata-block = %q, want failed", got)
	}
}

// Control: root's daemon keeps today's steps, and its metadata service stays non-fatal.
func TestRunRootDaemonUnchanged(t *testing.T) {
	log := &stepLog{}
	fail := map[string]error{"root-metadata-service": errors.New("unit not found")}
	status, err := run(context.Background(), Config{SkipFirewall: true}, nil, recordingSteps(log, fail))
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if status.Phase != "completed" {
		t.Fatalf("phase = %q", status.Phase)
	}
	for _, want := range []string{"install-root-docker", "restart-root-docker", "root-metadata-service"} {
		if !log.has(want) {
			t.Fatalf("root node skipped %q: %v", want, log.steps)
		}
	}
	if log.has("rootless-setup") || log.has("rootless-metadata-block") {
		t.Fatalf("root node ran rootless steps: %v", log.steps)
	}
}

// Control: a node on root's daemon still installs root's plugins.
func TestRunRootDaemonStillRunsThePluginSteps(t *testing.T) {
	log := &stepLog{}
	if _, err := run(context.Background(), Config{SkipFirewall: true}, nil, recordingSteps(log, nil)); err != nil {
		t.Fatalf("Run: %v", err)
	}
	for _, want := range []string{"install-root-docker", "buildx", "compose", "model-runner"} {
		if !log.has(want) {
			t.Fatalf("root node missing step %q: %v", want, log.steps)
		}
	}
}
