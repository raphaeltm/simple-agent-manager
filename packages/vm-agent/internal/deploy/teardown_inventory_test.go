package deploy

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestTeardownWithholdsUnmountWhenContainersRemain(t *testing.T) {
	for _, tc := range []struct {
		name    string
		current bool
	}{
		{"failed apply without current release", false},
		{"compose down left a container", true},
	} {
		t.Run(tc.name, func(t *testing.T) { assertTeardownWithholdsUnmount(t, tc.current) })
	}
}

func assertTeardownWithholdsUnmount(t *testing.T, current bool) {
	t.Helper()
	dir := t.TempDir()
	disk := newTestDiskState(t, dir)
	if current {
		writeTeardownRelease(t, disk)
	}
	script := filepath.Join(dir, "docker")
	if err := os.WriteFile(script, []byte("#!/bin/sh\nif [ \"$1\" = ps ]; then echo database-container; fi\n"), 0755); err != nil {
		t.Fatal(err)
	}
	mounts := &recordingVolumeMounter{}
	engine := NewEngine(disk, nil, EngineConfig{EnvironmentID: "env-a", ComposeCmd: script, DockerCmd: script, VolumeMounter: mounts})
	err := engine.Teardown(t.Context())
	if err == nil || !strings.Contains(err.Error(), "still has containers") {
		t.Fatalf("expected refusal, got %v", err)
	}
	if len(mounts.teardownRoots) != 0 {
		t.Fatal("unmounted a volume under a surviving container")
	}
	seq, err := disk.CurrentSeq()
	if err != nil {
		t.Fatal(err)
	}
	if current && seq != 1 {
		t.Fatal("cleared current release without teardown proof")
	}
}

func TestTeardownRetriesFailedInitialMountCleanup(t *testing.T) {
	dir := t.TempDir()
	disk := newTestDiskState(t, dir)
	state := &ReleaseState{Seq: 1, EnvironmentID: "env-a", NodeID: "node", Status: StatusFailedInitial, VolumeMountRoots: []string{"/mnt/sam-env-env-a/volumes/data"}}
	if err := disk.WriteRelease(state, "services: {}\n", ""); err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(dir, "docker")
	mustWriteTestFile(t, script, "#!/bin/sh\nexit 0\n", 0755)
	mounts := &recordingVolumeMounter{}
	engine := NewEngine(disk, nil, EngineConfig{EnvironmentID: "env-a", ComposeCmd: script, DockerCmd: script, VolumeMounter: mounts, CaddyfilePath: filepath.Join(dir, "Caddyfile"), CaddyReloadCmd: script})
	if err := engine.Teardown(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(mounts.teardownRoots) != 1 || mounts.teardownRoots[0] != state.VolumeMountRoots[0] {
		t.Fatalf("failed-initial mount cleanup was not retried: %v", mounts.teardownRoots)
	}
}

func TestTeardownSerializesWithPayloadFetch(t *testing.T) {
	t.Run("release", func(t *testing.T) { assertTeardownSerializesWithPayloadFetch(t, false) })
	t.Run("routes", func(t *testing.T) { assertTeardownSerializesWithPayloadFetch(t, true) })
}

func assertTeardownSerializesWithPayloadFetch(t *testing.T, routes bool) {
	t.Helper()
	entered := make(chan struct{})
	release := make(chan struct{})
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/deployment-env") {
			_, _ = w.Write([]byte(`{"interpolationEnv":{}}`))
			return
		}
		if strings.HasSuffix(r.URL.Path, "/deployment-release-events") {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		close(entered)
		<-release
		http.Error(w, "fixture payload refused", http.StatusConflict)
	}))
	defer ts.Close()
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	dir := t.TempDir()
	disk := newTestDiskState(t, dir)
	script := filepath.Join(dir, "docker")
	mustWriteTestFile(t, script, "#!/bin/sh\nexit 0\n", 0755)
	engine := NewEngine(disk, nil, EngineConfig{EnvironmentID: "env-a", NodeID: "node", ControlPlaneURL: ts.URL, CallbackToken: "callback", ComposeCmd: script, DockerCmd: script, CaddyfilePath: filepath.Join(dir, "Caddyfile"), CaddyReloadCmd: script})
	applyDone := make(chan error, 1)
	go func() {
		if routes {
			applyDone <- engine.FetchAndApplyRoutes(t.Context(), 1)
		} else {
			applyDone <- engine.FetchAndApply(t.Context(), 1)
		}
	}()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("payload fetch did not reach barrier")
	}
	// A blocked real payload fetch must cause prompt, typed teardown refusal.
	teardownDone := make(chan error, 1)
	go func() { teardownDone <- engine.Teardown(t.Context()) }()
	select {
	case err := <-teardownDone:
		if !errors.Is(err, ErrDeploymentLifecycleBusy) {
			t.Fatalf("expected typed busy refusal: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("teardown blocked behind payload fetch")
	}
	unblock()
	if err := <-applyDone; err == nil {
		t.Fatal("expected fixture fetch refusal")
	}
	if err := engine.Teardown(t.Context()); err != nil {
		t.Fatalf("teardown retry after fetch completion: %v", err)
	}
}

type retryMountMounter struct {
	recordingVolumeMounter
	fail bool
}

func (m *retryMountMounter) TeardownMounts(ctx context.Context, roots []string) error {
	if m.fail {
		return fmt.Errorf("filesystem busy")
	}
	return m.recordingVolumeMounter.TeardownMounts(ctx, roots)
}

func TestTeardownMountFailureRemainsRetryable(t *testing.T) {
	dir := t.TempDir()
	disk := newTestDiskState(t, dir)
	writeTeardownRelease(t, disk)
	script := filepath.Join(dir, "docker")
	mustWriteTestFile(t, script, "#!/bin/sh\nexit 0\n", 0755)
	mounts := &retryMountMounter{fail: true}
	engine := NewEngine(disk, nil, EngineConfig{EnvironmentID: "env-a", ComposeCmd: script, DockerCmd: script, VolumeMounter: mounts, CaddyfilePath: filepath.Join(dir, "Caddyfile"), CaddyReloadCmd: script})
	if err := engine.Teardown(t.Context()); err == nil || !strings.Contains(err.Error(), "filesystem busy") {
		t.Fatalf("acknowledged failed unmount: %v", err)
	}
	if seq, _ := disk.CurrentSeq(); seq != 1 {
		t.Fatal("cleared current after failed unmount")
	}
	mounts.fail = false
	if err := engine.Teardown(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(mounts.teardownRoots) != 1 {
		t.Fatal("unmount not retried")
	}
}

func TestTeardownRetriesCaddyReloadAfterSnippetRemoval(t *testing.T) {
	dir := t.TempDir()
	disk := newTestDiskState(t, dir)
	writeTeardownRelease(t, disk)
	script := filepath.Join(dir, "docker")
	mustWriteTestFile(t, script, "#!/bin/sh\nexit 0\n", 0755)
	caddyfile := filepath.Join(dir, "active", "Caddyfile")
	sites := filepath.Join(dir, "active", "sites")
	if err := os.MkdirAll(sites, 0755); err != nil {
		t.Fatal(err)
	}
	mustWriteTestFile(t, filepath.Join(sites, "env-a.caddy"), "route", 0644)
	reload := filepath.Join(dir, "reload")
	marker := filepath.Join(dir, "reload-failed-once")
	mustWriteTestFile(t, reload, "#!/bin/sh\nif [ ! -f \"$CADDY_RELOAD_MARKER\" ]; then touch \"$CADDY_RELOAD_MARKER\"; exit 1; fi\necho retried >> \"$CADDY_RELOAD_MARKER\"\n", 0755)
	t.Setenv("CADDY_RELOAD_MARKER", marker)
	engine := NewEngine(disk, nil, EngineConfig{EnvironmentID: "env-a", ComposeCmd: script, DockerCmd: script, VolumeMounter: &recordingVolumeMounter{}, CaddyfilePath: caddyfile, CaddyReloadCmd: reload})
	if err := engine.Teardown(t.Context()); err == nil {
		t.Fatal("expected first reload failure")
	}
	if _, err := os.Stat(filepath.Join(sites, "env-a.caddy")); !os.IsNotExist(err) {
		t.Fatalf("snippet was not removed: %v", err)
	}
	if err := engine.Teardown(t.Context()); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(marker)
	if err != nil || !strings.Contains(string(data), "retried") {
		t.Fatalf("reload was not retried: %s %v", data, err)
	}
}

func TestTeardownAfterPartialReleaseWrite(t *testing.T) {
	dir := t.TempDir()
	disk := newTestDiskState(t, dir)
	originalWrite := disk.writeReleaseFile
	// Fail the actual compose rename after WriteRelease created its directory.
	disk.writeReleaseFile = func(path, content string, mode os.FileMode) error {
		if err := os.Mkdir(path, 0755); err != nil {
			return err
		}
		return originalWrite(path, content, mode)
	}
	if err := disk.WriteRelease(&ReleaseState{Seq: 1}, "services: {}", ""); err == nil || !strings.Contains(err.Error(), "write compose file") {
		t.Fatalf("expected real compose write failure, got %v", err)
	}
	disk.writeReleaseFile = originalWrite
	// A later release must not make the abandoned, never-mountable write fatal.
	state := &ReleaseState{Seq: 2, EnvironmentID: "env-a", VolumeMountRoots: []string{"/mnt/sam-env-env-a/volumes/data"}}
	if err := disk.WriteRelease(state, "services: {}", ""); err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(dir, "docker")
	mustWriteTestFile(t, script, "#!/bin/sh\nexit 0\n", 0755)
	mounts := &recordingVolumeMounter{}
	engine := NewEngine(disk, nil, EngineConfig{EnvironmentID: "env-a", ComposeCmd: script, DockerCmd: script, VolumeMounter: mounts, CaddyfilePath: filepath.Join(dir, "Caddyfile"), CaddyReloadCmd: script})
	if err := engine.Teardown(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(mounts.teardownRoots) != 1 {
		t.Fatalf("later release mount cleanup missing: %v", mounts.teardownRoots)
	}
}

func TestTeardownRefusesCorruptedPreviouslyMountableRelease(t *testing.T) {
	dir := t.TempDir()
	disk := newTestDiskState(t, dir)
	writeTeardownRelease(t, disk)
	// Missing inventory after a successful write is corruption, not proof that
	// this release never reached mounting. Preserve it and fail closed.
	if err := os.Remove(filepath.Join(disk.releaseDir(1), "metadata.json")); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(disk.ComposeFilePath(1)); err != nil {
		t.Fatal(err)
	}
	// A failed rewrite cannot remove a directory from a previous mountable write.
	originalWrite := disk.writeReleaseFile
	disk.writeReleaseFile = func(path, content string, mode os.FileMode) error {
		if err := os.Mkdir(path, 0755); err != nil {
			return err
		}
		return originalWrite(path, content, mode)
	}
	if err := disk.WriteRelease(&ReleaseState{Seq: 1}, "services: {}", ""); err == nil {
		t.Fatal("expected failed rewrite")
	}
	disk.writeReleaseFile = originalWrite
	if _, err := os.Stat(disk.CaddyfilePath(1)); err != nil {
		t.Fatalf("discarded earlier release: %v", err)
	}
	mounts := &recordingVolumeMounter{}
	engine := NewEngine(disk, nil, EngineConfig{EnvironmentID: "env-a", VolumeMounter: mounts})
	if err := engine.Teardown(t.Context()); err == nil {
		t.Fatal("acknowledged unknown mount inventory")
	}
	if len(mounts.teardownRoots) != 0 {
		t.Fatal("unmounted without complete inventory")
	}
	if seq, _ := disk.CurrentSeq(); seq != 1 {
		t.Fatal("discarded current corrupted release")
	}
}

func TestTeardownInventoryUsesDockerInsteadOfComposeWrapper(t *testing.T) {
	for _, composeCmd := range []string{"docker-compose", "sudo docker compose"} {
		t.Run(composeCmd, func(t *testing.T) {
			dir := t.TempDir()
			disk := newTestDiskState(t, dir)
			script := filepath.Join(dir, "docker")
			mustWriteTestFile(t, script, "#!/bin/sh\nif [ \"$1\" != ps ]; then exit 2; fi\necho surviving-database\n", 0755)
			t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
			engine := NewEngine(disk, nil, EngineConfig{EnvironmentID: "env-a", ComposeCmd: composeCmd})
			if err := engine.Teardown(t.Context()); !errors.Is(err, ErrComposeProjectHasContainers) {
				t.Fatalf("did not query Docker independently of %q: %v", composeCmd, err)
			}
		})
	}
}

func TestTeardownStopsFailedFirstApplyWithoutCurrent(t *testing.T) {
	dir := t.TempDir()
	disk := newTestDiskState(t, dir)
	running := filepath.Join(dir, "running")
	allowStop := filepath.Join(dir, "allow-stop")
	t.Setenv("PARTIAL_APPLY_RUNNING", running)
	t.Setenv("PARTIAL_APPLY_ALLOW_STOP", allowStop)
	script := filepath.Join(dir, "docker")
	mustWriteTestFile(t, script, `#!/bin/sh
case "$*" in
  *" up "*) touch "$PARTIAL_APPLY_RUNNING"; exit 1 ;;
  *" down"*) if [ ! -f "$PARTIAL_APPLY_ALLOW_STOP" ]; then exit 1; fi; rm -f "$PARTIAL_APPLY_RUNNING" ;;
  "ps "*) if [ -f "$PARTIAL_APPLY_RUNNING" ]; then echo surviving-database; fi ;;
esac
`, 0755)
	pub, priv := generateTestKeys(t)
	verifier, err := NewVerifier(base64.StdEncoding.EncodeToString(pub))
	if err != nil {
		t.Fatal(err)
	}
	mounts := &recordingVolumeMounter{}
	cfg := EngineConfig{EnvironmentID: "env-a", NodeID: "node-a", ComposeCmd: script, DockerCmd: script, VolumeMounter: mounts, CaddyfilePath: filepath.Join(dir, "Caddyfile"), CaddyReloadCmd: "/bin/true"}
	engine := NewEngine(disk, verifier, cfg)
	payload := &ApplyPayload{EnvironmentID: "env-a", NodeID: "node-a", Seq: 1, ExpiresAt: time.Now().Add(time.Hour).Unix(), ComposeYAML: "services: {}", VolumeMounts: []VolumeMount{{Name: "data", MountRoot: expectedVolumeMountRoot("env-a", "data"), ProviderVolumeID: "volume-a"}}}
	payload.Signature, err = SignPayload(payload, priv)
	if err != nil {
		t.Fatal(err)
	}
	if err := engine.Apply(t.Context(), payload); err == nil || !strings.Contains(err.Error(), "compose up") {
		t.Fatalf("expected apply to start containers then fail: %v", err)
	}
	if _, err := os.Stat(running); err != nil {
		t.Fatalf("incident fixture left no containers: %v", err)
	}
	if seq, err := disk.CurrentSeq(); err != nil || seq != 0 {
		t.Fatalf("expected no current pointer: %d %v", seq, err)
	}
	// Recreate the engine to model restart; keep the real failed release on disk.
	mounts.teardownRoots = nil
	engine = NewEngine(disk, verifier, cfg)
	if err := engine.Teardown(t.Context()); !errors.Is(err, ErrComposeProjectHasContainers) {
		t.Fatalf("acknowledged surviving containers: %v", err)
	}
	if len(mounts.teardownRoots) != 0 {
		t.Fatal("unmounted under surviving containers")
	}
	if err := os.WriteFile(allowStop, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := engine.Teardown(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(running); !os.IsNotExist(err) {
		t.Fatalf("container survived teardown: %v", err)
	}
	if len(mounts.teardownRoots) != 1 {
		t.Fatalf("volume not cleaned after stop: %v", mounts.teardownRoots)
	}
}

func TestTeardownDoesNotStopUnboundPartialRelease(t *testing.T) {
	for _, field := range []string{"sequence", "environment", "node", "status"} {
		t.Run(field, func(t *testing.T) {
			dir := t.TempDir()
			disk := newTestDiskState(t, dir)
			state := &ReleaseState{Seq: 1, EnvironmentID: "env-a", NodeID: "node-a", Status: StatusFailedInitial}
			if err := disk.WriteRelease(state, "services: {}", ""); err != nil {
				t.Fatal(err)
			}
			switch field {
			case "sequence":
				state.Seq = 2
			case "environment":
				state.EnvironmentID = "other"
			case "node":
				state.NodeID = "other"
			case "status":
				state.Status = StatusApplied
			}
			data, err := json.Marshal(state)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(disk.releaseDir(1), "metadata.json"), data, 0600); err != nil {
				t.Fatal(err)
			}
			log := filepath.Join(dir, "commands")
			t.Setenv("UNBOUND_PARTIAL_COMMANDS", log)
			script := filepath.Join(dir, "docker")
			mustWriteTestFile(t, script, "#!/bin/sh\necho \"$*\" >> \"$UNBOUND_PARTIAL_COMMANDS\"\nif [ \"$1\" = ps ]; then echo surviving-database; fi\n", 0755)
			engine := NewEngine(disk, nil, EngineConfig{EnvironmentID: "env-a", NodeID: "node-a", ComposeCmd: script, DockerCmd: script})
			if err := engine.Teardown(t.Context()); !errors.Is(err, ErrComposeProjectHasContainers) {
				t.Fatalf("expected absence refusal: %v", err)
			}
			commands, err := os.ReadFile(log)
			if err != nil || strings.Contains(string(commands), "down") {
				t.Fatalf("stopped unbound release: %s %v", commands, err)
			}
		})
	}
}
