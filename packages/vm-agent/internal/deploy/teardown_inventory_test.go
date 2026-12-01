package deploy

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestTeardownWithholdsUnmountWhenContainersRemain(t *testing.T) {
	for _, current := range []bool{false, true} {
		name := "failed apply without current release"
		if current {
			name = "compose down left a container"
		}
		t.Run(name, func(t *testing.T) {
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
		})
	}
}
