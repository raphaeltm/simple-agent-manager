package server

import (
	"context"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// These tests drive the real capture for both runtimes with a small budget.

// restoreRepository restores the saved bundle into a fresh clone and returns it.
func (trip *sleepRoundTrip) restoreRepository(manifest snapshotManifest) string {
	trip.t.Helper()
	clone := filepath.Join(trip.t.TempDir(), "clone")
	runGit(trip.t, trip.repo, "clone", "-q", trip.remote, clone)
	ctx := context.Background()
	restore, err := trip.server.fetchSnapshotRestore(ctx, "ws-1", "chat-1", "token")
	if err != nil {
		trip.t.Fatal(err)
	}
	state := snapshotGitState{BaseCommit: manifest.BaseCommit, Git: manifest.Git}
	if err := trip.server.downloadAndRestoreWIPWithGitState(ctx, restore.Download.WIP, "token", defaultSnapshotTransferIdleTimeout, clone, state); err != nil {
		trip.t.Fatalf("restore repository: %v", err)
	}
	return clone
}

func importantLeftOut(manifest snapshotManifest) []string {
	var paths []string
	for _, entry := range manifest.LeftOut {
		if entry.Important {
			paths = append(paths, entry.Path)
		}
	}
	return paths
}

func TestSleepLeavesOutTheBiggestNewRepositoryFiles(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(4*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		trip.repoFiles = map[string]string{
			"data/model.bin":     incompressible(1, 6*testMiB),
			"-odd name\n.bin":    incompressible(2, 5*testMiB),
			"notes.txt":          "keep me",
			"src/generated.data": incompressible(3, testMiB),
		}
		trip.staged = []string{"data/model.bin"}
		manifest := trip.mustSleepCompletely()
		want := []string{filepath.Join(trip.repo, "data/model.bin"), filepath.Join(trip.repo, "-odd name\n.bin")}
		if got := importantLeftOut(manifest); !slices.Equal(got, want) {
			t.Fatalf("left out %q, want %q", got, want)
		}
		clone := trip.restoreRepository(manifest)
		assertStartupPreservedFile(t, filepath.Join(clone, "notes.txt"), "keep me")
		assertStartupPreservedFile(t, filepath.Join(clone, "src/generated.data"), trip.repoFiles["src/generated.data"])
		assertAbsent(t, filepath.Join(clone, "data/model.bin"))
		trip.wake()
		// The person's own index and files are untouched.
		if status := gitOutput(t, trip.repo, "status", "--porcelain", "--", "data/model.bin"); !strings.HasPrefix(status, "A") {
			t.Fatalf("status = %q, want the file still staged", status)
		}
	})
}

func TestNewRepositoryFileOverThePerFileLimitDoesNotCostTheSleep(t *testing.T) {
	settings := compressedSnapshotConfig(8*testMiB, 64*testMiB)
	settings["entryThresholdBytes"] = testMiB
	forEachSnapshotRuntime(t, settings, func(t *testing.T, trip *sleepRoundTrip) {
		trip.repoFiles = map[string]string{"dump.sql": strings.Repeat("a", 2*testMiB)}
		manifest := trip.mustSleepCompletely()
		if got := importantLeftOut(manifest); !slices.Equal(got, []string{filepath.Join(trip.repo, "dump.sql")}) {
			t.Fatalf("left out %q, want dump.sql", got)
		}
	})
}

func TestRepositoryWinsWhenTheConversationDoesNotFit(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(10*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		// Two chunks of small conversation files: the first fills most of the budget.
		for _, name := range []string{"a", "b", "c"} {
			writeNestedHomeFile(t, trip.home, ".codex/sessions/"+name+".jsonl", incompressible(int64(name[0]), 7*testMiB))
		}
		trip.repoFiles = map[string]string{"work.bin": incompressible(9, 6*testMiB)}
		manifest := trip.sleep()
		if manifest.Status != "degraded" || manifest.Artifacts["wip"].SizeBytes < 6*testMiB {
			t.Fatalf("manifest = %s, artifacts %#v, want a degraded save that holds the repository", manifest.Status, manifest.Artifacts)
		}
		if got := importantLeftOut(manifest); len(got) != 0 {
			t.Fatalf("left out %q, want all repository work kept", got)
		}
		assertStartupPreservedFile(t, filepath.Join(trip.restoreRepository(manifest), "work.bin"), trip.repoFiles["work.bin"])
	})
}

func TestRepositoryWinsWhenCommittedWorkLeavesNoRoomForTheConversation(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(6*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		writeNestedHomeFile(t, trip.home, ".codex/sessions/long.jsonl", incompressible(1, 3*testMiB))
		trip.repoFiles = map[string]string{"committed.bin": incompressible(2, 4*testMiB), "huge.bin": incompressible(3, 5*testMiB)}
		trip.committed = []string{"committed.bin"}
		manifest := trip.sleep()
		if manifest.Status != "degraded" || manifest.Artifacts["wip"].SizeBytes < 4*testMiB {
			t.Fatalf("manifest = %s/%s %#v, want the commits saved", manifest.Status, manifest.Degradation, manifest.Artifacts)
		}
		var lost []string
		for _, entry := range manifest.Skipped {
			lost = append(lost, entry.Path)
		}
		slices.Sort(lost)
		if want := []string{"~/.codex/sessions/long.jsonl", "~/.codex/sessions/rollout.jsonl"}; !slices.Equal(lost, want) {
			t.Fatalf("skipped %q, want the conversation named once: %q", lost, want)
		}
		if got := importantLeftOut(manifest); !slices.Equal(got, []string{filepath.Join(trip.repo, "huge.bin")}) {
			t.Fatalf("left out %q, want huge.bin once", got)
		}
	})
}

func TestOldConversationsMakeRoomForThisOne(t *testing.T) {
	for _, harness := range []struct{ agentType, current, old string }{
		{"openai-codex", ".codex/sessions/2026/12/rollout-2026-12-26-acp-1.jsonl", ".codex/sessions/2026/11/rollout-2026-11-01-acp-0.jsonl"},
		{"claude-code", ".claude/projects/-w/acp-1.jsonl", ".claude/projects/-w/acp-0.jsonl"},
	} {
		t.Run(harness.agentType, func(t *testing.T) {
			forEachSnapshotRuntime(t, compressedSnapshotConfig(12*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
				trip.agentType = harness.agentType
				current := incompressible(1, 10*testMiB)
				writeNestedHomeFile(t, trip.home, harness.current, current)
				writeNestedHomeFile(t, trip.home, harness.old, incompressible(2, 9*testMiB))
				writeNestedHomeFile(t, trip.home, "keep/plan.md", "plan")
				manifest := trip.mustSleepCompletely()
				if got := leftOutPaths(manifest.LeftOut); !slices.Equal(got, []string{"~/" + harness.old}) || manifest.LeftOut[0].Important {
					t.Fatalf("left out %#v, want only the old conversation, not marked important", manifest.LeftOut)
				}
				home := trip.wake()
				assertStartupPreservedFile(t, filepath.Join(home, harness.current), current)
				assertStartupPreservedFile(t, filepath.Join(home, "keep/plan.md"), "plan")
			})
		})
	}
}

func TestUnrecognizedConversationKeepsAllHarnessStateRequired(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(12*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		// No file is named after the session, so nothing says which of these a wake needs.
		writeNestedHomeFile(t, trip.home, ".codex/sessions/one.jsonl", incompressible(1, 9*testMiB))
		writeNestedHomeFile(t, trip.home, ".codex/sessions/two.jsonl", incompressible(2, 9*testMiB))
		if manifest := trip.sleep(); manifest.Status != "degraded" || len(manifest.Skipped) != 1 {
			t.Fatalf("manifest = %s skipped %#v, want the lost file to stop the sleep", manifest.Status, manifest.Skipped)
		}
	})
}

func TestKeptAndAttachedFilesThatDoNotFitAreImportant(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(3*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		writeNestedHomeFile(t, trip.home, "keep/render.mov", incompressible(1, 4*testMiB))
		writeNestedHomeFile(t, trip.home, "sdk/lib", incompressible(2, 5*testMiB))
		writeNestedHomeFile(t, snapshotAttachmentsDir, "upload-1/scan.pdf", incompressible(3, 6*testMiB))
		manifest := trip.mustSleepCompletely()
		want := []string{filepath.Join(snapshotAttachmentsDir, "upload-1"), "~/keep/render.mov", "~/sdk"}
		if got := leftOutPaths(manifest.LeftOut); !slices.Equal(got, want) {
			t.Fatalf("left out %q, want %q (important first, then largest)", got, want)
		}
		if got := importantLeftOut(manifest); !slices.Equal(got, want[:2]) {
			t.Fatalf("important = %q, want %q", got, want[:2])
		}
	})
}
