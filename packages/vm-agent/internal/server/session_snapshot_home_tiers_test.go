package server

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/klauspost/compress/zstd"
	"github.com/workspace/vm-agent/internal/config"
)

// A sleep keeps the conversation, ~/keep, attached files and repository work, and leaves out what
// does not fit (task 2026-12-25-sleep-keeps-what-matters). Every case runs the real capture and the
// real restore of both runtimes.

const testMiB = 1024 * 1024

type sleepRoundTrip struct {
	t         *testing.T
	container bool
	home      string
	server    *Server
	store     *startupSnapshotStore
}

func forEachSnapshotRuntime(t *testing.T, config map[string]any, run func(t *testing.T, trip *sleepRoundTrip)) {
	t.Helper()
	for _, runtime := range []string{"standalone", "container"} {
		t.Run(runtime, func(t *testing.T) { run(t, newSleepRoundTrip(t, runtime == "container", config)) })
	}
}

func newSleepRoundTrip(t *testing.T, container bool, prepareConfig map[string]any) *sleepRoundTrip {
	t.Helper()
	home := t.TempDir()
	isolateStartupSnapshotHome(t, home)
	previous := snapshotAttachmentsDir
	snapshotAttachmentsDir = filepath.Join(t.TempDir(), "private")
	t.Cleanup(func() { snapshotAttachmentsDir = previous })
	store := &startupSnapshotStore{artifacts: make(map[string][]byte), config: prepareConfig}
	control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !store.serve(w, r) {
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	t.Cleanup(control.Close)
	writeNestedHomeFile(t, home, ".codex/sessions/rollout.jsonl", "conversation")
	return &sleepRoundTrip{t: t, container: container, home: home, store: store,
		server: &Server{config: &config.Config{Role: config.RoleStandalone, ControlPlaneURL: control.URL}}}
}

func (trip *sleepRoundTrip) sleep() snapshotManifest {
	trip.t.Helper()
	repo, _, _ := initSnapshotRemoteRepoWithHistory(trip.t, 4096)
	writeLocalTaskWork(trip.t, repo, "sam/keeps")
	input := &sessionSnapshotHandlerInput{
		workspaceID: "ws-1", sessionID: "agent-1", chatSessionID: "chat-1", runtimeName: "vm",
		runtime: &WorkspaceRuntime{ID: "ws-1", WorkspaceDir: repo}, callbackToken: "token",
		agentType: "openai-codex", acpSessionID: "acp-1",
	}
	if trip.container {
		input.runtime.WorkspaceDir = trip.t.TempDir()
		input.containerTarget = &containerSnapshotTarget{workDir: repo}
	}
	if _, err := trip.server.hibernateSessionSnapshot(context.Background(), input); err != nil {
		trip.t.Fatalf("capture failed: %v", err)
	}
	trip.store.mu.Lock()
	defer trip.store.mu.Unlock()
	return trip.store.manifest
}

// mustSleepCompletely is what the control plane requires before it stops the machine.
func (trip *sleepRoundTrip) mustSleepCompletely() snapshotManifest {
	trip.t.Helper()
	manifest := trip.sleep()
	if manifest.Status != "available" || manifest.Degradation != "none" || len(manifest.Skipped) != 0 {
		trip.t.Fatalf("manifest = %s/%s skipped %#v, want a complete snapshot", manifest.Status, manifest.Degradation, manifest.Skipped)
	}
	if manifest.Artifacts["wip"].SizeBytes == 0 || manifest.Artifacts["home"].SizeBytes != int64(len(trip.store.artifacts["home"])) {
		trip.t.Fatalf("artifacts = %#v, want home and wip as uploaded", manifest.Artifacts)
	}
	if manifest.Artifacts["home"].Compression == snapshotCompressionZstd {
		// Nothing of a cut-off group may remain, not even behind the end marker.
		decoder, err := zstd.NewReader(bytes.NewReader(trip.store.artifacts["home"]))
		if err != nil {
			trip.t.Fatal(err)
		}
		defer decoder.Close()
		if _, err := io.Copy(io.Discard, decoder); err != nil {
			trip.t.Fatalf("archive does not decode to its end: %v", err)
		}
	}
	return manifest
}

// wake restores into an empty HOME on what looks like a new machine and returns that HOME.
func (trip *sleepRoundTrip) wake() string {
	trip.t.Helper()
	home := trip.t.TempDir()
	isolateStartupSnapshotHome(trip.t, home)
	snapshotAttachmentsDir = filepath.Join(trip.t.TempDir(), "private")
	ctx := context.Background()
	restore, err := trip.server.fetchSnapshotRestore(ctx, "ws-1", "chat-1", "token")
	if err != nil {
		trip.t.Fatal(err)
	}
	limits := snapshotRestoreHomeLimits(restore, choosePositiveInt64(restore.Config.TotalBudgetBytes, defaultSnapshotTotalBudgetBytes))
	if trip.container {
		err = trip.server.downloadAndExtractContainerHome(ctx, &containerSnapshotTarget{}, restore.Download.Home, "token", defaultSnapshotTransferIdleTimeout, limits)
	} else {
		err = trip.server.downloadAndExtractSessionStateTar(ctx, restore.Download.Home, "token", defaultSnapshotTransferIdleTimeout, limits)
	}
	if err != nil {
		trip.t.Fatalf("restore failed: %v", err)
	}
	assertStartupPreservedFile(trip.t, filepath.Join(home, ".codex/sessions/rollout.jsonl"), "conversation")
	return home
}

func compressedSnapshotConfig(totalBudget, uncompressed int64) map[string]any {
	return map[string]any{"totalBudgetBytes": totalBudget, "entryThresholdBytes": totalBudget,
		"homeCompression": "zstd", "uncompressedMaxBytes": uncompressed}
}

func incompressible(seed int64, size int) string {
	data := make([]byte, size)
	rand.New(rand.NewSource(seed)).Read(data)
	return string(data)
}

func assertAbsent(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatalf("%s: err = %v, want it absent", path, err)
	}
}

func TestSleepLeavesOutAnOversizedToolchainAndKeepsTheRest(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(2*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		for index := range 6 {
			writeNestedHomeFile(t, trip.home, fmt.Sprintf("sdk/go1.26.12/lib%d/a.bin", index), incompressible(int64(index), testMiB))
		}
		writeNestedHomeFile(t, trip.home, "keep/data/results.csv", incompressible(50, testMiB/2))
		writeNestedHomeFile(t, trip.home, "notes.txt", "a note")
		writeNestedHomeFile(t, trip.home, ".local/share/other-tool/state", "tool state")
		writeNestedHomeFile(t, trip.home, ".gemini/antigravity-acp/conversation.db", "antigravity")

		manifest := trip.mustSleepCompletely()
		if got := leftOutPaths(manifest.LeftOut); !slices.Equal(got, []string{"~/sdk"}) || manifest.LeftOutCount != 1 {
			t.Fatalf("left out %#v (count %d), want only ~/sdk", manifest.LeftOut, manifest.LeftOutCount)
		}
		if entry := manifest.LeftOut[0]; entry.SizeBytes != 6*testMiB || entry.Files != 6 || entry.Reason != snapshotLeftOutTooBig {
			t.Fatalf("left out %#v, want 6 files and 6 MiB", entry)
		}
		if total := manifest.Artifacts["home"].SizeBytes + manifest.Artifacts["wip"].SizeBytes; total > 2*testMiB {
			t.Fatalf("artifacts take %d bytes, over the budget", total)
		}

		home := trip.wake()
		assertStartupPreservedFile(t, filepath.Join(home, "keep/data/results.csv"), incompressible(50, testMiB/2))
		assertStartupPreservedFile(t, filepath.Join(home, "notes.txt"), "a note")
		assertStartupPreservedFile(t, filepath.Join(home, ".local/share/other-tool/state"), "tool state")
		assertStartupPreservedFile(t, filepath.Join(home, ".gemini/antigravity-acp/conversation.db"), "antigravity")
		// Half a toolchain is worse than none.
		assertAbsent(t, filepath.Join(home, "sdk"))
	})
}

func TestSleepPrefersKeepOverOtherFilesOfAnySize(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(2*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		writeNestedHomeFile(t, trip.home, "keep/model.bin", incompressible(1, testMiB+testMiB/2))
		writeNestedHomeFile(t, trip.home, "aaa/smaller.bin", incompressible(2, testMiB))
		manifest := trip.mustSleepCompletely()
		if got := leftOutPaths(manifest.LeftOut); !slices.Equal(got, []string{"~/aaa"}) {
			t.Fatalf("left out %v, want the ordinary folder, not ~/keep", got)
		}
		home := trip.wake()
		assertStartupPreservedFile(t, filepath.Join(home, "keep/model.bin"), incompressible(1, testMiB+testMiB/2))
	})
}

// The log is larger than the budget, larger than one required chunk, and stores each image twice
// in one line the way Claude does.
func TestSleepSavesAConversationLogLargerThanTheBudget(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(5*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		var log strings.Builder
		for index := range 6 {
			image := fmt.Sprintf("%x", incompressible(int64(index), testMiB/2))
			fmt.Fprintf(&log, `{"message":{"data":"%s"},"toolUseResult":{"base64":"%s"}}`+"\n", image, image)
		}
		if log.Len() < 12*testMiB {
			t.Fatalf("log is only %d bytes", log.Len())
		}
		writeNestedHomeFile(t, trip.home, ".codex/sessions/huge.jsonl", log.String())
		manifest := trip.mustSleepCompletely()
		artifact := manifest.Artifacts["home"]
		if artifact.Compression != "zstd" || artifact.UncompressedBytes < int64(log.Len()) || artifact.SizeBytes >= 5*testMiB {
			t.Fatalf("home artifact = %#v, want a compressed archive under the budget", artifact)
		}
		assertStartupPreservedFile(t, filepath.Join(trip.wake(), ".codex/sessions/huge.jsonl"), log.String())
	})
}

func TestSleepStillDegradesWhenConversationStateDoesNotFit(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(2*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		writeNestedHomeFile(t, trip.home, ".codex/sessions/huge.jsonl", incompressible(1, 9*testMiB))
		manifest := trip.sleep()
		if manifest.Status != "degraded" || manifest.Degradation != "entries-skipped" || len(manifest.Skipped) != 1 || manifest.Skipped[0].Path != "~/.codex/sessions/huge.jsonl" {
			t.Fatalf("manifest = %s/%s skipped %#v, want the huge log named as lost", manifest.Status, manifest.Degradation, manifest.Skipped)
		}
		// The rest of the conversation state is still saved for the fallback.
		assertAbsent(t, filepath.Join(trip.wake(), ".codex/sessions/huge.jsonl"))
	})
}

func TestSleepSurvivesUnreadableOptionalFiles(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can read every file")
	}
	forEachSnapshotRuntime(t, compressedSnapshotConfig(2*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		writeNestedHomeFile(t, trip.home, "data/secret.bin", "unreadable")
		writeNestedHomeFile(t, trip.home, "data/fine.txt", "readable")
		writeNestedHomeFile(t, trip.home, "locked/inside.txt", "x")
		writeNestedHomeFile(t, trip.home, "zzz.txt", "after")
		if err := os.Chmod(filepath.Join(trip.home, "data/secret.bin"), 0); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(filepath.Join(trip.home, "locked"), 0); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(filepath.Join(trip.home, "locked"), 0o700) })
		manifest := trip.mustSleepCompletely()
		if !slices.Contains(leftOutPaths(manifest.LeftOut), "~/data") {
			t.Fatalf("left out %#v, want ~/data reported", manifest.LeftOut)
		}
		home := trip.wake()
		assertStartupPreservedFile(t, filepath.Join(home, "data/fine.txt"), "readable")
		assertStartupPreservedFile(t, filepath.Join(home, "zzz.txt"), "after")
	})
}

func TestSleepFailsClosedOnUnreadableConversationState(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can read every file")
	}
	forEachSnapshotRuntime(t, compressedSnapshotConfig(2*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		path := filepath.Join(trip.home, ".codex/sessions/rollout.jsonl")
		if err := os.Chmod(path, 0); err != nil {
			t.Fatal(err)
		}
		if manifest := trip.sleep(); manifest.Status != "degraded" || manifest.Degradation != "home-skipped" {
			t.Fatalf("manifest = %s/%s, want home-skipped", manifest.Status, manifest.Degradation)
		}
	})
}

func TestAttachedFilesSurviveSleep(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(2*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		writeNestedHomeFile(t, snapshotAttachmentsDir, "upload-1/report.pdf", "attached")
		writeNestedHomeFile(t, trip.home, "big.bin", incompressible(1, 3*testMiB))
		manifest := trip.mustSleepCompletely()
		if got := leftOutPaths(manifest.LeftOut); !slices.Equal(got, []string{"~/big.bin"}) {
			t.Fatalf("left out %v, want only ~/big.bin", got)
		}
		trip.wake()
		assertStartupPreservedFile(t, filepath.Join(snapshotAttachmentsDir, "upload-1/report.pdf"), "attached")
	})
}

// A path where attached files cannot be written must not cost the user the conversation.
func TestAttachedFilesThatCannotBeRestoredDoNotFailTheWake(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(2*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		writeNestedHomeFile(t, snapshotAttachmentsDir, "upload-1/report.pdf", "attached")
		writeNestedHomeFile(t, trip.home, "notes.txt", "a note")
		trip.mustSleepCompletely()
		home := t.TempDir()
		isolateStartupSnapshotHome(t, home)
		// A symlinked parent is refused by both runtimes' destination checks.
		blocked := t.TempDir()
		if err := os.Symlink(t.TempDir(), filepath.Join(blocked, "link")); err != nil {
			t.Fatal(err)
		}
		snapshotAttachmentsDir = filepath.Join(blocked, "link", "private")
		limits := zstdHomeLimits(2*testMiB, 64*testMiB)
		var err error
		if trip.container {
			err = trip.server.downloadAndExtractContainerHome(context.Background(), &containerSnapshotTarget{}, "/download/home", "token", defaultSnapshotTransferIdleTimeout, limits)
		} else {
			err = trip.server.downloadAndExtractSessionStateTar(context.Background(), "/download/home", "token", defaultSnapshotTransferIdleTimeout, limits)
		}
		if err != nil {
			t.Fatalf("restore failed: %v", err)
		}
		assertStartupPreservedFile(t, filepath.Join(home, ".codex/sessions/rollout.jsonl"), "conversation")
		assertStartupPreservedFile(t, filepath.Join(home, "notes.txt"), "a note")
		assertAbsent(t, filepath.Join(blocked, "link", "private", "upload-1/report.pdf"))
	})
}

// A control plane without compression gets the plain tar it has always received.
func TestSleepWithoutAdvertisedCompressionStaysAPlainTar(t *testing.T) {
	forEachSnapshotRuntime(t, map[string]any{"totalBudgetBytes": 2 * testMiB, "entryThresholdBytes": testMiB}, func(t *testing.T, trip *sleepRoundTrip) {
		writeNestedHomeFile(t, trip.home, "notes.txt", "a note")
		writeNestedHomeFile(t, trip.home, "go/big.bin", strings.Repeat("compressible", testMiB/4))
		manifest := trip.mustSleepCompletely()
		archive := trip.store.artifacts["home"]
		if bytes.HasPrefix(archive, zstdFrameMagic) || len(archive)%512 != 0 || manifest.Artifacts["home"].Compression != "" {
			t.Fatalf("archive is not a plain tar: %#v", manifest.Artifacts["home"])
		}
		if got := leftOutPaths(manifest.LeftOut); !slices.Equal(got, []string{"~/go"}) {
			t.Fatalf("left out %v, want ~/go", got)
		}
		assertStartupPreservedFile(t, filepath.Join(trip.wake(), "notes.txt"), "a note")
	})
}

// A lowered limit must not strand a session that already sleeps.
func TestCompressedSnapshotRestoresAfterTheUncompressedLimitWasLowered(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(2*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		content := strings.Repeat("log line\n", testMiB)
		writeNestedHomeFile(t, trip.home, ".codex/sessions/long.jsonl", content)
		trip.mustSleepCompletely()
		trip.store.mu.Lock()
		trip.store.config = compressedSnapshotConfig(2*testMiB, 1024)
		trip.store.mu.Unlock()
		assertStartupPreservedFile(t, filepath.Join(trip.wake(), ".codex/sessions/long.jsonl"), content)
	})
}

// --- archiver edge cases that need a source which misbehaves on cue ---

type scriptedHomeSource struct {
	localSnapshotHomeSource
	truncate   bool
	listErr    error
	streamHook func(rel string, body io.Reader) (io.Reader, error)
}

func (s scriptedHomeSource) inventory(ctx context.Context, root snapshotArchiveRoot, scope snapshotScope) ([]snapshotInventoryEntry, bool, error) {
	entries, _, err := s.localSnapshotHomeSource.inventory(ctx, root, scope)
	if scope != snapshotScopeRest {
		return entries, false, err
	}
	return entries, s.truncate, errors.Join(err, s.listErr)
}

func (s scriptedHomeSource) stream(ctx context.Context, root snapshotArchiveRoot, rels []string, tolerant bool, visit snapshotEntryVisitor) error {
	return s.localSnapshotHomeSource.stream(ctx, root, rels, tolerant, func(rel string, header *tar.Header, body io.Reader) error {
		if s.streamHook != nil {
			var err error
			if body, err = s.streamHook(rel, body); err != nil {
				return err
			}
		}
		return visit(rel, header, body)
	})
}

type failingReader struct {
	reader io.Reader
	left   int
}

func (r *failingReader) Read(p []byte) (int, error) {
	if r.left <= 0 {
		return 0, errors.New("input/output error")
	}
	n, err := r.reader.Read(p[:min(len(p), r.left)])
	r.left -= n
	return n, err
}

func savedNames(t *testing.T, saved savedTestHome) []string {
	t.Helper()
	names, err := validateSnapshotHomeTar(saved.path, 1<<30, 1<<30)
	if err != nil {
		t.Fatal(err)
	}
	return names
}

func TestOptionalFileThatFailsHalfwayIsCutOutOfTheArchive(t *testing.T) {
	for _, limits := range []snapshotHomeLimits{zstdHomeLimits(4*testMiB, 64*testMiB), plainHomeLimits(4*testMiB, 4*testMiB)} {
		home := t.TempDir()
		writeNestedHomeFile(t, home, ".codex/state", "state")
		writeNestedHomeFile(t, home, "a.txt", "a")
		writeNestedHomeFile(t, home, "broken/file.bin", incompressible(1, testMiB))
		writeNestedHomeFile(t, home, "z/file.bin", incompressible(2, testMiB+1))
		source := scriptedHomeSource{localSnapshotHomeSource: localTestHome(home), streamHook: func(rel string, body io.Reader) (io.Reader, error) {
			if rel == "broken/file.bin" {
				return &failingReader{reader: body, left: testMiB / 2}, nil
			}
			return body, nil
		}}
		saved := mustSaveTestHome(t, source, limits)
		defer os.Remove(saved.path)
		names := savedNames(t, saved)
		if slices.Contains(names, "broken/file.bin") || !slices.Contains(names, "a.txt") || !slices.Contains(names, "z/file.bin") || !slices.Contains(names, ".codex/state") {
			t.Fatalf("saved %v, want everything but the broken file", names)
		}
		if got := leftOutPaths(saved.leftOut); !slices.Equal(got, []string{"~/broken"}) || saved.leftOut[0].Reason != snapshotLeftOutUnreadable {
			t.Fatalf("left out %#v, want ~/broken unreadable", saved.leftOut)
		}

		source.streamHook = func(rel string, body io.Reader) (io.Reader, error) {
			if rel == ".codex/state" {
				return &failingReader{reader: body, left: 2}, nil
			}
			return body, nil
		}
		if _, err := saveTestHome(context.Background(), source, limits); err == nil {
			t.Fatal("a conversation file that failed halfway was accepted")
		}
	}
}

// vanishingHomeSource deletes a file between the listing and the read, as a running tool does.
type vanishingHomeSource struct {
	snapshotHomeSource
	path string
}

func (s vanishingHomeSource) stream(ctx context.Context, root snapshotArchiveRoot, rels []string, tolerant bool, visit snapshotEntryVisitor) error {
	if tolerant {
		_ = os.Remove(s.path)
	}
	return s.snapshotHomeSource.stream(ctx, root, rels, tolerant, visit)
}

func TestSleepSurvivesOptionalFilesThatVanish(t *testing.T) {
	forEachSnapshotRuntime(t, nil, func(t *testing.T, trip *sleepRoundTrip) {
		writeNestedHomeFile(t, trip.home, "data/gone.tmp", "gone")
		writeNestedHomeFile(t, trip.home, "data/stays.txt", "stays")
		var source snapshotHomeSource = localTestHome(trip.home)
		if trip.container {
			source = containerSnapshotHomeSource{server: trip.server, target: &containerSnapshotTarget{}}
		}
		saved := mustSaveTestHome(t, vanishingHomeSource{source, filepath.Join(trip.home, "data/gone.tmp")}, zstdHomeLimits(testMiB, testMiB))
		defer os.Remove(saved.path)
		if names := savedNames(t, saved); !slices.Contains(names, "data/stays.txt") || slices.Contains(names, "data/gone.tmp") {
			t.Fatalf("saved %v, want the file that stayed", names)
		}
		if len(saved.skipped) != 0 || !slices.Equal(leftOutPaths(saved.leftOut), []string{"~/data"}) || saved.leftOut[0].Files != 1 {
			t.Fatalf("skipped %#v left out %#v, want one file of ~/data reported", saved.skipped, saved.leftOut)
		}
	})
}

// growingHomeSource appends to a file while tar is in the middle of it. tar then finishes the
// archive but exits with 1, "file changed as we read it".
type growingHomeSource struct {
	snapshotHomeSource
	home, rel string
}

func (s growingHomeSource) stream(ctx context.Context, root snapshotArchiveRoot, rels []string, tolerant bool, visit snapshotEntryVisitor) error {
	return s.snapshotHomeSource.stream(ctx, root, rels, tolerant, func(rel string, header *tar.Header, body io.Reader) error {
		if rel == s.rel {
			file, err := os.OpenFile(filepath.Join(s.home, rel), os.O_APPEND|os.O_WRONLY, 0)
			if err != nil {
				return err
			}
			_, writeErr := file.WriteString("more")
			if err := errors.Join(writeErr, file.Close()); err != nil {
				return err
			}
		}
		return visit(rel, header, body)
	})
}

func TestFileThatChangesWhileReadOnlyFailsRequiredState(t *testing.T) {
	home := t.TempDir()
	isolateStartupSnapshotHome(t, home)
	content := incompressible(1, 2*testMiB)
	writeNestedHomeFile(t, home, ".codex/log", content)
	writeNestedHomeFile(t, home, "data/log", content)
	container := containerSnapshotHomeSource{server: &Server{config: &config.Config{Role: config.RoleStandalone}}, target: &containerSnapshotTarget{}}
	limits := zstdHomeLimits(8*testMiB, 8*testMiB)
	saved := mustSaveTestHome(t, growingHomeSource{container, home, "data/log"}, limits)
	defer os.Remove(saved.path)
	if names := savedNames(t, saved); !slices.Contains(names, "data/log") || len(saved.leftOut) != 0 {
		t.Fatalf("saved %v left out %#v, want the optional file kept", names, saved.leftOut)
	}
	if _, err := saveTestHome(context.Background(), growingHomeSource{container, home, ".codex/log"}, limits); err == nil {
		t.Fatal("conversation state that changed while it was read was accepted")
	}
}

// A conversation that is treated as optional could be lost without failing the save.
func TestEveryHarnessConversationIsRequired(t *testing.T) {
	forEachSnapshotRuntime(t, nil, func(t *testing.T, trip *sleepRoundTrip) {
		conversations := []string{
			".claude/projects/p/s.jsonl", ".claude.json", ".codex/sessions/s.jsonl", ".gemini/tmp/chats/s.json",
			".gemini/antigravity-acp/s.db", ".local/share/opencode/s.db", ".config/opencode/state.json",
			".local/share/amp/threads/s.json", ".vibe/logs/session/s.json",
		}
		for _, rel := range conversations {
			writeNestedHomeFile(t, trip.home, rel, strings.Repeat("x", 200))
		}
		writeNestedHomeFile(t, trip.home, "ordinary/s.jsonl", strings.Repeat("x", 200))
		var source snapshotHomeSource = localTestHome(trip.home)
		if trip.container {
			source = containerSnapshotHomeSource{server: trip.server, target: &containerSnapshotTarget{}}
		}
		saved := mustSaveTestHome(t, source, snapshotHomeLimits{archiveBytes: testMiB, contentBytes: testMiB, fileBytes: 100})
		defer os.Remove(saved.path)
		var lost []string
		for _, entry := range saved.skipped {
			lost = append(lost, strings.TrimPrefix(entry.Path, "~/"))
		}
		slices.Sort(lost)
		slices.Sort(conversations)
		if !slices.Equal(lost, conversations) || !slices.Equal(leftOutPaths(saved.leftOut), []string{"~/ordinary"}) {
			t.Fatalf("degrading %v, left out %v; want %v and ~/ordinary", lost, leftOutPaths(saved.leftOut), conversations)
		}
	})
}

func TestSourceThatStopsKeepsWhatWasAlreadySaved(t *testing.T) {
	home := t.TempDir()
	writeNestedHomeFile(t, home, ".codex/state", "state")
	writeNestedHomeFile(t, home, "a/file", "1")
	writeNestedHomeFile(t, home, "b/file", "22")
	writeNestedHomeFile(t, home, "c/file", "333")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	source := scriptedHomeSource{localSnapshotHomeSource: localTestHome(home), streamHook: func(rel string, body io.Reader) (io.Reader, error) {
		if rel == "b/file" {
			cancel()
			return nil, context.Canceled
		}
		return body, nil
	}}
	saved, err := saveTestHome(ctx, source, zstdHomeLimits(testMiB, testMiB))
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(saved.path)
	if names := savedNames(t, saved); !slices.Contains(names, "a/file") || slices.Contains(names, "b/file") || slices.Contains(names, "b") || slices.Contains(names, "c/file") {
		t.Fatalf("saved %v, want only what came before the stop", names)
	}
	if got := leftOutPaths(saved.leftOut); !slices.Equal(got, []string{"~/c", "~/b"}) || saved.leftOut[0].Reason != snapshotLeftOutTime {
		t.Fatalf("left out %#v, want ~/b and ~/c for lack of time", saved.leftOut)
	}
}

func TestTruncatedListingOnlyCostsOptionalFiles(t *testing.T) {
	home := t.TempDir()
	writeNestedHomeFile(t, home, ".codex/state", "state")
	writeNestedHomeFile(t, home, "keep/k", "kept")
	writeNestedHomeFile(t, home, "a/file", "1")
	writeNestedHomeFile(t, home, "z/file", "1")
	source := scriptedHomeSource{localSnapshotHomeSource: localTestHome(home), truncate: true, listErr: errors.New("permission denied")}
	saved := mustSaveTestHome(t, source, zstdHomeLimits(testMiB, testMiB))
	defer os.Remove(saved.path)
	names := savedNames(t, saved)
	if len(saved.skipped) != 0 || !slices.Contains(names, "keep/k") || !slices.Contains(names, "a/file") || slices.Contains(names, "z/file") {
		t.Fatalf("saved %v skipped %#v, want all but the possibly incomplete last folder", names, saved.skipped)
	}
	if got := leftOutPaths(saved.leftOut); !slices.Contains(got, "~/z") || !slices.Contains(got, "~") {
		t.Fatalf("left out %v, want the cut listing and ~/z reported", got)
	}
}

// The limit applies to the finished file, so tar headers, padding and the end marker count.
func TestArchiveNeverExceedsItsByteLimit(t *testing.T) {
	home := t.TempDir()
	writeNestedHomeFile(t, home, ".codex/state", "state")
	for index := range 40 {
		writeNestedHomeFile(t, home, fmt.Sprintf("dir%02d/file", index), incompressible(int64(index), 100))
	}
	full := false
	for limit := int64(8 * 1024); limit < 72*1024; limit += 700 {
		for _, limits := range []snapshotHomeLimits{zstdHomeLimits(limit, testMiB), {archiveBytes: limit, contentBytes: testMiB, fileBytes: testMiB}} {
			saved := mustSaveTestHome(t, localTestHome(home), limits)
			info, err := os.Stat(saved.path)
			if err != nil {
				t.Fatal(err)
			}
			names := savedNames(t, saved)
			_ = os.Remove(saved.path)
			if info.Size() > limit {
				t.Fatalf("archive is %d bytes, limit %d", info.Size(), limit)
			}
			// Every folder is either saved whole or reported.
			if folders := (len(names) - 2) / 2; folders+len(saved.leftOut) != 40 || len(saved.skipped) != 0 {
				t.Fatalf("limit %d: %d folders saved, %d left out, skipped %#v", limit, folders, len(saved.leftOut), saved.skipped)
			}
			full = full || len(saved.leftOut) == 0
		}
	}
	if !full {
		t.Fatal("no limit was large enough to save everything, so the test proves little")
	}
}

func TestLeftOutListIsBoundedAndLargestFirst(t *testing.T) {
	var entries []snapshotLeftOutEntry
	for index := range 400 {
		entries = append(entries, snapshotLeftOutEntry{Path: fmt.Sprintf("~/dir%d-%s", index, strings.Repeat("p", 5000)), Reason: snapshotLeftOutTooBig, SizeBytes: int64(index)})
	}
	var manifest snapshotManifest
	applySnapshotLeftOut(&manifest, entries)
	encoded, err := json.Marshal(manifest.LeftOut)
	if err != nil {
		t.Fatal(err)
	}
	if manifest.LeftOutCount != 400 || manifest.LeftOut[0].SizeBytes != 399 || len(manifest.LeftOut) != snapshotOmittedEntriesMax || len(encoded) > 64*1024 {
		t.Fatalf("list has %d of %d entries in %d bytes", len(manifest.LeftOut), manifest.LeftOutCount, len(encoded))
	}
	note := snapshotLeftOutNote(&manifest)
	if !strings.Contains(note, "- and 390 more") || strings.Count(note, "\n- ~/dir") != snapshotLeftOutNoteEntries {
		t.Fatalf("note does not name the largest entries and count the rest: %.300s", note)
	}
	if snapshotLeftOutNote(&snapshotManifest{}) != "" || snapshotLeftOutNote(nil) != "" {
		t.Fatal("a complete snapshot must not produce a note")
	}
}

// The whole path: a sleep that leaves something out, a wake on a new machine, and the first
// prompt that reaches the agent process.
func TestWokenAgentIsToldOnceWhatWasLeftOut(t *testing.T) {
	repo, remote := initSnapshotRemoteRepo(t)
	home := t.TempDir()
	isolateStartupSnapshotHome(t, home)
	writeNestedHomeFile(t, home, "go/toolchain.bin", incompressible(1, 3*testMiB))
	promptLog := filepath.Join(t.TempDir(), "prompts")
	t.Setenv("SAM_TEST_INSTANT_PROMPT_LOG", promptLog)
	store := &startupSnapshotStore{artifacts: make(map[string][]byte), config: compressedSnapshotConfig(2*testMiB, 64*testMiB)}
	f := newInstantStartupFixture(t, instantStartupScenario{handleExtra: store.serve})
	f.prepareSession(t, instantStartupScenario{})
	runtime := f.server.workspaces["workspace-1"]
	runtime.WorkspaceDir, runtime.ContainerWorkDir = repo, repo
	f.server.config.WorkspaceDir, f.server.config.ContainerWorkDir = repo, repo
	response := nodeManagementPOST(t, f.server, f.server.handleHibernateAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/hibernate", map[string]any{"chatSessionId": "chat-1", "runtime": "cf-container", "agentType": "openai-codex", "freshHarnessExpected": true})
	if response.Code != http.StatusOK || store.manifest.Status != "available" || len(store.manifest.LeftOut) != 1 {
		t.Fatalf("capture=%d %s, manifest %#v", response.Code, response.Body.String(), store.manifest)
	}
	isolateStartupSnapshotHome(t, t.TempDir())
	result, woken := restoreStartupSnapshotServer(t, f, cloneSnapshotRemote(t, remote))
	if result["status"] != "restored" {
		t.Fatalf("restore = %#v", result)
	}
	woken.sessionHostMu.Lock()
	host := woken.sessionHosts["workspace-1:restored-agent"]
	woken.sessionHostMu.Unlock()
	for _, text := range []string{"/compact", "continue please", "and again"} {
		params, _ := json.Marshal(map[string]any{"sessionId": "fresh-restored-acp", "prompt": []map[string]string{{"type": "text", "text": text}}})
		host.HandlePrompt(context.Background(), json.RawMessage(`1`), params, "viewer-1", false)
	}
	logged, err := os.ReadFile(promptLog)
	if err != nil {
		t.Fatal(err)
	}
	prompts := strings.Split(strings.TrimSpace(string(logged)), "\n")
	if len(prompts) != 3 {
		t.Fatalf("agent received %d prompts, want 3: %s", len(prompts), logged)
	}
	for index, want := range []bool{false, true, false} {
		if got := strings.Contains(prompts[index], "[Note from SAM]") && strings.Contains(prompts[index], "~/go"); got != want {
			t.Fatalf("prompt %d carries the note = %v, want %v: %s", index, got, want, prompts[index])
		}
	}
}
