package server

import (
	"os"
	"path/filepath"
	"testing"
)

// Every harness directory uses the same HOME capture/restore path. Exercise
// hibernateSessionSnapshot, restore into a fresh HOME, then perform the write
// the non-root agent needs. .claude.json is a file, not a state directory.
func TestSnapshotStateFoldersWritableAfterWake(t *testing.T) {
	forEachSnapshotRuntime(t, nil, func(t *testing.T, trip *sleepRoundTrip) {
		trip.agentType = "claude-code"
		for _, dir := range snapshotHarnessPaths {
			if dir == ".claude.json" {
				continue
			}
			writeNestedHomeFile(t, trip.home, dir+"/projects/acp-1.jsonl", "synthetic conversation\n")
			if err := os.Chmod(filepath.Join(trip.home, dir), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(filepath.Join(trip.home, dir, "projects"), 0o700); err != nil {
				t.Fatal(err)
			}
		}
		trip.mustSleepCompletely()
		home := trip.wake()
		for _, dir := range snapshotHarnessPaths {
			if dir == ".claude.json" {
				continue
			}
			parent := filepath.Join(home, dir, "projects")
			info, err := os.Stat(parent)
			if err != nil || info.Mode().Perm() != 0o700 {
				t.Fatalf("restored state folder mode for %s: %v", dir, err)
			}
			assertStartupPreservedFile(t, filepath.Join(parent, "acp-1.jsonl"), "synthetic conversation\n")
			if err := os.Mkdir(filepath.Join(parent, "after-wake"), 0o700); err != nil {
				t.Fatalf("state mkdir after wake for %s: %v", dir, err)
			}
			if err := os.WriteFile(filepath.Join(parent, "after-wake", "compacted.jsonl"), []byte("synthetic compacted state\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	})
}
