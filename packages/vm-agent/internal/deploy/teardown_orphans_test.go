package deploy

import (
	"context"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestTeardownRemovesInterruptedUpdateOrphansAfterRestart(t *testing.T) {
	dir := t.TempDir()
	disk := newTestDiskState(t, dir)
	writeTeardownRelease(t, disk)
	orphan := filepath.Join(dir, "new-worker-container")
	inspectionFailure := filepath.Join(dir, "inspection-fails")
	t.Setenv("UPDATE_ORPHAN", orphan)
	t.Setenv("UPDATE_INSPECTION_FAILURE", inspectionFailure)
	script := filepath.Join(dir, "docker")
	mustWriteTestFile(t, script, `#!/bin/sh
case "$*" in
  *"/2/docker-compose.yml up "*) touch "$UPDATE_ORPHAN"; exec sleep 30 ;;
  *"/1/docker-compose.yml down --remove-orphans"*) rm -f "$UPDATE_ORPHAN" ;;
  "ps "*)
    if [ -f "$UPDATE_INSPECTION_FAILURE" ]; then exit 1; fi
    if [ -f "$UPDATE_ORPHAN" ]; then echo new-worker-container; fi ;;
esac
`, 0755)
	pub, priv := generateTestKeys(t)
	verifier, err := NewVerifier(base64.StdEncoding.EncodeToString(pub))
	if err != nil {
		t.Fatal(err)
	}
	mounts := &recordingVolumeMounter{}
	cfg := EngineConfig{EnvironmentID: "env-a", NodeID: "node", ComposeCmd: script, DockerCmd: script, VolumeMounter: mounts, CaddyfilePath: filepath.Join(dir, "Caddyfile"), CaddyReloadCmd: "/bin/true"}
	engine := NewEngine(disk, verifier, cfg)
	payload := &ApplyPayload{EnvironmentID: "env-a", NodeID: "node", Seq: 2, ExpiresAt: time.Now().Add(time.Hour).Unix(), ComposeYAML: "services:\n  new-worker:\n    image: nginx\n", VolumeMounts: []VolumeMount{{Name: "data", MountRoot: expectedVolumeMountRoot("env-a", "data"), ProviderVolumeID: "volume-a"}}}
	payload.Signature, err = SignPayload(payload, priv)
	if err != nil {
		t.Fatal(err)
	}
	interruptUpdateAfterNewServiceStarts(t, engine, payload, orphan)
	if seq, err := disk.CurrentSeq(); err != nil || seq != 1 {
		t.Fatalf("interrupted update advanced current: %d %v", seq, err)
	}
	if _, err := os.Stat(orphan); err != nil {
		t.Fatalf("incident fixture lost new service: %v", err)
	}
	mounts.teardownRoots = nil
	engine = NewEngine(disk, verifier, cfg)
	// Even a successful down is inconclusive when Docker inventory fails.
	if err := os.WriteFile(inspectionFailure, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := engine.Teardown(t.Context()); err == nil || !strings.Contains(err.Error(), "inspect deployment compose project") {
		t.Fatalf("expected inventory failure: %v", err)
	}
	if len(mounts.teardownRoots) != 0 {
		t.Fatal("unmounted without Docker absence proof")
	}
	if err := os.Remove(inspectionFailure); err != nil {
		t.Fatal(err)
	}
	if err := engine.Teardown(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		t.Fatalf("new service survived teardown: %v", err)
	}
	if len(mounts.teardownRoots) != 1 {
		t.Fatalf("volume cleanup after orphan removal missing: %v", mounts.teardownRoots)
	}
}

// interruptUpdateAfterNewServiceStarts reproduces the restart boundary using the
// real apply context, after Compose has actually started the newly named service.
func interruptUpdateAfterNewServiceStarts(t *testing.T, engine *Engine, payload *ApplyPayload, orphan string) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	applyDone := make(chan error, 1)
	go func() { applyDone <- engine.Apply(ctx, payload) }()
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	deadline := time.After(5 * time.Second)
waitingForNewService:
	for {
		select {
		case <-deadline:
			t.Fatal("update never started its new service")
		case <-ticker.C:
			if _, err := os.Stat(orphan); err == nil {
				break waitingForNewService
			}
		}
	}
	// Kill the real apply context after up starts a new service. Cleanup inherits
	// the cancelled context, leaving the old current pointer and the new container.
	cancel()
	select {
	case err := <-applyDone:
		if err == nil || !strings.Contains(err.Error(), "compose up") {
			t.Fatalf("expected interrupted compose up: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("cancelled apply did not finish")
	}
}
