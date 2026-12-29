package server

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// mutateCaptureSource holds the real source at its read boundary, while a separate writer
// appends to the real conversation file. The capture still enters through hibernate, uploads,
// completes, downloads and restores using the production paths for each runtime.
type mutateCaptureSource struct {
	snapshotHomeSource
	rel    string
	mutate func()
}

func TestRequiredHomeRetryHonorsParentCancellation(t *testing.T) {
	home := t.TempDir()
	writeNestedHomeFile(t, home, ".codex/state", "required state")
	t.Setenv("TMPDIR", t.TempDir())
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	started := make(chan struct{})
	previous := snapshotHomeRetryTimer
	snapshotHomeRetryTimer = func(delay time.Duration) *time.Timer {
		timer := time.NewTimer(delay)
		close(started) // The real retry timer exists before the parent cancels it.
		return timer
	}
	t.Cleanup(func() { snapshotHomeRetryTimer = previous })
	source := scriptedHomeSource{homeOnlySource: localTestHome(home), streamHook: func(_ string, body io.Reader) (io.Reader, error) {
		return body, errSnapshotHomeChanged
	}}
	capture := snapshotArtifactCapture{server: &Server{config: &config.Config{
		SessionSnapshotHomeRetryTimeout: time.Minute, SessionSnapshotHomeRetryInterval: time.Minute,
	}}}
	result := make(chan error, 1)
	go func() {
		_, err := capture.captureConsistentHome(ctx, source, zstdHomeLimits(testMiB, testMiB))
		result <- err
	}()
	<-started
	cancel()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("got %v, want parent cancellation", err)
		}
	case <-time.After(time.Second):
		t.Fatal("retry did not stop on parent cancellation")
	}
	archives, err := filepath.Glob(filepath.Join(os.TempDir(), "sam-session-home-*.tar"))
	if err != nil || len(archives) != 0 {
		t.Fatalf("cancelled capture leaked %v (%v)", archives, err)
	}
}

func TestTarMutationDoesNotHideAReadOrArchiveWriteFailure(t *testing.T) {
	waitErr := exec.Command("sh", "-c", "exit 1").Run()
	if waitErr == nil {
		t.Fatal("fixture did not exit 1")
	}
	for _, readErr := range []error{fmt.Errorf("%w: %w", errSnapshotArchiveWrite, syscall.ENOSPC), io.ErrUnexpectedEOF} {
		err := snapshotTarStreamError("", readErr, waitErr, false, "tar: transcript: file changed as we read it")
		if !errors.Is(err, readErr) || errors.Is(err, errSnapshotHomeChanged) {
			t.Fatalf("got %v, want the permanent source/sink failure %v", err, readErr)
		}
	}
	if err := snapshotTarStreamError("", nil, waitErr, false, "tar: transcript: file changed as we read it"); !errors.Is(err, errSnapshotHomeChanged) {
		t.Fatalf("control did not identify mutation: %v", err)
	}
	if err := snapshotTarStreamError("", nil, waitErr, false, "tar: unreadable"); err == nil || errors.Is(err, errSnapshotHomeChanged) {
		t.Fatalf("ordinary tar exit 1 must fail without retry: %v", err)
	}
}

func TestSleepRefusesConversationStateThatNeverStabilizes(t *testing.T) {
	for _, tc := range conversationFirstCases {
		t.Run(tc.agentType, func(t *testing.T) {
			for _, failure := range []string{"growing", "partial-record", "shrinking"} {
				t.Run(failure, func(t *testing.T) {
					forEachSnapshotRuntime(t, compressedSnapshotConfig(8*testMiB, 16*testMiB), func(t *testing.T, trip *sleepRoundTrip) { captureConversationThatNeverStabilizes(t, trip, tc, failure) })
				})
			}
		})
	}
}

func (s mutateCaptureSource) stream(ctx context.Context, root snapshotArchiveRoot, rels []string, tolerant bool, visit snapshotEntryVisitor) error {
	return s.snapshotHomeSource.stream(ctx, root, rels, tolerant, func(rel string, header *tar.Header, body io.Reader) error {
		if !tolerant && rel == s.rel {
			s.mutate()
		}
		return visit(rel, header, body)
	})
}

func installCaptureWriter(t *testing.T, rel string, mutate func()) {
	t.Helper()
	previous := snapshotHomeSourceForCapture
	snapshotHomeSourceForCapture = func(c *snapshotArtifactCapture) snapshotHomeSource {
		return mutateCaptureSource{snapshotHomeSource: previous(c), rel: rel, mutate: mutate}
	}
	t.Cleanup(func() { snapshotHomeSourceForCapture = previous })
}

func appendCaptureRecord(t *testing.T, path, text string) {
	t.Helper()
	done := make(chan error, 1)
	go func() {
		file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
		if err != nil {
			done <- err
			return
		}
		_, err = file.WriteString(text)
		closeErr := file.Close()
		if err == nil {
			err = closeErr
		}
		done <- err
	}()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// More than the pipe buffers: tar must still be reading when the writer appends.
func nativeCaptureRecord(agentType, text string) string {
	if agentType == "claude-code" {
		return fmt.Sprintf(`{"type":"user","uuid":"00000000-0000-4000-8000-000000000001","sessionId":"acp-1","timestamp":"2026-12-29T00:00:00.000Z","message":{"role":"user","content":[{"type":"text","text":%q}]}}`+"\n", text)
	}
	return fmt.Sprintf(`{"timestamp":"2026-12-29T00:00:00.000Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":%q}]}}`+"\n", text)
}

func captureTranscript(agentType string) string {
	return nativeCaptureRecord(agentType, strings.Repeat("a", 2*testMiB))
}

func assertRestoredTranscript(t *testing.T, home, rel, want string) {
	t.Helper()
	got, err := os.ReadFile(filepath.Join(home, rel))
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != want {
		t.Fatalf("restored %d bytes, want exact %d bytes", len(got), len(want))
	}
	if len(got) == 0 || got[len(got)-1] != '\n' {
		t.Fatal("restored a torn last record")
	}
	for index, line := range bytes.Split(bytes.TrimSuffix(got, []byte("\n")), []byte("\n")) {
		if !json.Valid(line) {
			t.Fatalf("restored record %d is invalid JSON", index)
		}
	}
}

func TestSleepRetriesAConversationThatGrowsDuringCapture(t *testing.T) {
	for _, tc := range conversationFirstCases {
		t.Run(tc.agentType, func(t *testing.T) {
			forEachSnapshotRuntime(t, compressedSnapshotConfig(8*testMiB, 16*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
				trip.agentType = tc.agentType
				initial, appended := captureTranscript(tc.agentType), nativeCaptureRecord(tc.agentType, "complete")
				writeNestedHomeFile(t, trip.home, tc.conversation, initial)
				writeNestedHomeFile(t, trip.home, ".codex/auth.json", "synthetic credential excluded")
				writeNestedHomeFile(t, trip.home, ".claude/.credentials.json", "synthetic credential excluded")
				reads := 0
				installCaptureWriter(t, tc.conversation, func() {
					reads++
					if reads == 1 {
						appendCaptureRecord(t, filepath.Join(trip.home, tc.conversation), appended)
					}
				})
				trip.mustSleepCompletely()
				if reads < 2 {
					t.Fatalf("read %d times, want a fresh read after the append", reads)
				}
				home := trip.wakeWhatWasSaved()
				assertRestoredTranscript(t, home, tc.conversation, initial+appended)
				assertAbsent(t, filepath.Join(home, ".codex/auth.json"))
				assertAbsent(t, filepath.Join(home, ".claude/.credentials.json"))
			})
		})
	}
}

func TestSleepWaitsForTheLastConversationRecord(t *testing.T) {
	for _, tc := range conversationFirstCases {
		t.Run(tc.agentType, func(t *testing.T) {
			forEachSnapshotRuntime(t, compressedSnapshotConfig(8*testMiB, 16*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
				trip.agentType = tc.agentType
				initial := captureTranscript(tc.agentType)
				record := nativeCaptureRecord(tc.agentType, "complete")
				partial, rest := record[:len(record)/2], record[len(record)/2:]
				writeNestedHomeFile(t, trip.home, tc.conversation, initial)
				reads := 0
				installCaptureWriter(t, tc.conversation, func() {
					reads++
					switch reads {
					case 1:
						appendCaptureRecord(t, filepath.Join(trip.home, tc.conversation), partial)
					case 3:
						appendCaptureRecord(t, filepath.Join(trip.home, tc.conversation), rest)
					}
				})
				trip.mustSleepCompletely()
				if reads < 4 {
					t.Fatalf("read %d times, accepted an incomplete record", reads)
				}
				assertRestoredTranscript(t, trip.wakeWhatWasSaved(), tc.conversation, initial+partial+rest)
			})
		})
	}
}

func captureConversationThatNeverStabilizes(t *testing.T, trip *sleepRoundTrip, tc conversationFirstCase, failure string) {
	t.Setenv("TMPDIR", t.TempDir())
	trip.agentType = tc.agentType
	trip.server.config.SessionSnapshotHomeRetryTimeout = 150 * time.Millisecond
	trip.server.config.SessionSnapshotHomeRetryInterval = 10 * time.Millisecond
	path := filepath.Join(trip.home, tc.conversation)
	initial := captureTranscript(tc.agentType)
	if failure == "partial-record" {
		initial += "{\"type\":"
	}
	writeNestedHomeFile(t, trip.home, tc.conversation, initial)
	reads := 0
	var started time.Time
	installCaptureWriter(t, tc.conversation, func() {
		reads++
		if reads == 1 {
			started = time.Now()
		}
		assertCaptureTempFileCount(t, 1)
		mutateRequiredCaptureFile(t, path, failure)
	})
	manifest := trip.sleep()
	assertUnstableHomeManifest(t, manifest)
	elapsed := time.Since(started)
	if reads < 2 || elapsed < 150*time.Millisecond || elapsed > 3*time.Second {
		t.Fatalf("%d reads took %s, want retries within bounded window", reads, elapsed)
	}
	assertCaptureTempFileCount(t, 0)
}

func assertUnstableHomeManifest(t *testing.T, manifest snapshotManifest) {
	t.Helper()
	if manifest.Status != "degraded" || manifest.Degradation != "home-skipped" || manifest.Artifacts["home"].SizeBytes != 0 || manifest.Artifacts["wip"].SizeBytes == 0 {
		t.Fatalf("manifest = %#v, want visible HOME refusal with repository kept", manifest)
	}
	if !strings.Contains(fmt.Sprint(manifest.Skipped), "required HOME") {
		t.Fatalf("missing consistency diagnostic: %#v", manifest.Skipped)
	}
}

func assertCaptureTempFileCount(t *testing.T, want int) {
	t.Helper()
	archives, err := filepath.Glob(filepath.Join(os.TempDir(), "sam-session-home-*.tar"))
	if err != nil || len(archives) != want {
		t.Fatalf("temporary HOME files = %v (%v), want %d", archives, err, want)
	}
}

func mutateRequiredCaptureFile(t *testing.T, path, failure string) {
	t.Helper()
	switch failure {
	case "growing":
		appendCaptureRecord(t, path, "{\"type\":\"assistant\"}\n")
	case "shrinking":
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Truncate(path, info.Size()-1); err != nil {
			t.Fatal(err)
		}
	}
}
