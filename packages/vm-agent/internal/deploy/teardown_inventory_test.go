package deploy

import (
	"context"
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
	engine := NewEngine(disk, nil, EngineConfig{EnvironmentID: "env-a", ComposeCmd: script, VolumeMounter: mounts})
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
	engine := NewEngine(disk, nil, EngineConfig{EnvironmentID: "env-a", ComposeCmd: script, VolumeMounter: mounts, CaddyfilePath: filepath.Join(dir, "Caddyfile"), CaddyReloadCmd: script})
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
	engine := NewEngine(disk, nil, EngineConfig{EnvironmentID: "env-a", NodeID: "node", ControlPlaneURL: ts.URL, CallbackToken: "callback", ComposeCmd: script, CaddyfilePath: filepath.Join(dir, "Caddyfile"), CaddyReloadCmd: script})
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
	// This is a real fetch, not a manually-held mutex. Teardown must wait for it.
	teardownDone := make(chan error, 1)
	go func() { teardownDone <- engine.Teardown(t.Context()) }()
	select {
	case err := <-teardownDone:
		t.Fatalf("teardown passed an in-flight payload fetch: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	unblock()
	if err := <-applyDone; err == nil {
		t.Fatal("expected fixture fetch refusal")
	}
	if err := <-teardownDone; err != nil {
		t.Fatal(err)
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
	engine := NewEngine(disk, nil, EngineConfig{EnvironmentID: "env-a", ComposeCmd: script, VolumeMounter: mounts, CaddyfilePath: filepath.Join(dir, "Caddyfile"), CaddyReloadCmd: script})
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
	engine := NewEngine(disk, nil, EngineConfig{EnvironmentID: "env-a", ComposeCmd: script, VolumeMounter: &recordingVolumeMounter{}, CaddyfilePath: caddyfile, CaddyReloadCmd: reload})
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
