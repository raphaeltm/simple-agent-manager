package server

import (
	"context"
	"errors"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A wake downloads the save through the control plane. A large save takes longer to arrive than a
// callback may take, so only a stall or the snapshot operation timeout may stop the download
// (task 2026-12-28-sleep-save-size-admin-setting).

// sendInParts sends an artifact in parts with a pause after each one, never quiet for long.
func sendInParts(parts int, pause time.Duration) func(http.ResponseWriter, *http.Request, []byte) {
	return func(w http.ResponseWriter, _ *http.Request, artifact []byte) {
		size := len(artifact)/parts + 1
		for start := 0; start < len(artifact); start += size {
			_, _ = w.Write(artifact[start:min(start+size, len(artifact))])
			w.(http.Flusher).Flush()
			time.Sleep(pause)
		}
	}
}

func TestWakeDownloadsASaveThatTakesLongerThanACallbackMay(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(8*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		// Set before the sleep: its timing report reads the config from another goroutine.
		trip.server.config.HTTPCallbackTimeout = 600 * time.Millisecond
		kept := incompressible(1, testMiB)
		writeNestedHomeFile(t, trip.home, "keep/data.bin", kept)
		trip.repoFile = "uncommitted work"
		manifest := trip.mustSleepCompletely()

		// Eight parts, 150 ms apart: 1.2 s in all, twice the callback timeout.
		trip.store.download = sendInParts(8, 150*time.Millisecond)

		started := time.Now()
		home := trip.wake()
		if took := time.Since(started); took < time.Second {
			t.Fatalf("download took %s, want it slower than the callback timeout", took)
		}
		assertStartupPreservedFile(t, filepath.Join(home, "keep/data.bin"), kept)
		assertStartupPreservedFile(t, filepath.Join(trip.restoreRepository(manifest), "uncommitted.bin"), "uncommitted work")
	})
}

func TestWakeStopsADownloadThatStalls(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(8*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		writeNestedHomeFile(t, trip.home, "keep/data.bin", incompressible(1, testMiB))
		trip.mustSleepCompletely()

		trip.idleTimeout = 200 * time.Millisecond
		trip.store.download = func(w http.ResponseWriter, r *http.Request, artifact []byte) {
			_, _ = w.Write(artifact[:len(artifact)/2])
			w.(http.Flusher).Flush()
			select { // Nothing more arrives until the agent gives up.
			case <-r.Context().Done():
			case <-time.After(10 * time.Second):
			}
		}

		isolateStartupSnapshotHome(t, t.TempDir())
		err := trip.tryRestoreHome()
		if err == nil || !strings.Contains(err.Error(), "snapshot transfer stalled") {
			t.Fatalf("restore error = %v, want the stalled download reported", err)
		}
	})
}

func TestWakeDownloadCannotOutlastTheSnapshotOperationTimeout(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(8*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		writeNestedHomeFile(t, trip.home, "keep/data.bin", incompressible(1, testMiB))
		trip.mustSleepCompletely()

		trip.server.config.SessionSnapshotOperationTimeout = 400 * time.Millisecond
		trip.store.download = sendInParts(8, 150*time.Millisecond)

		isolateStartupSnapshotHome(t, t.TempDir())
		err := trip.tryRestoreHome()
		// The parts keep arriving, so this is the deadline and not the stall check.
		if err == nil || strings.Contains(err.Error(), "stalled") ||
			!(errors.Is(err, context.DeadlineExceeded) || strings.Contains(err.Error(), "deadline exceeded") || strings.Contains(err.Error(), "Client.Timeout")) {
			t.Fatalf("restore error = %v, want the download stopped at the snapshot operation timeout", err)
		}
	})
}
