package server

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

// These tests drive the real capture for both runtimes with a small budget.

// restoreRepository restores the saved bundle into a fresh clone and returns it.
func (trip *sleepRoundTrip) restoreRepository(manifest snapshotManifest) string {
	trip.t.Helper()
	clone := withoutAutoMaintenance(trip.t, cloneFilteredSnapshotRemote(trip.t, trip.remote))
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

// Leaving out a committed file would save its deletion or undo the change to it.
func TestCommittedFilesOverThePerFileLimitAreNeverLeftOut(t *testing.T) {
	settings := compressedSnapshotConfig(16*testMiB, 64*testMiB)
	settings["entryThresholdBytes"] = testMiB
	forEachSnapshotRuntime(t, settings, func(t *testing.T, trip *sleepRoundTrip) {
		original := incompressible(1, 2*testMiB)
		trip.repoFiles = map[string]string{"edited.bin": original, "staged.bin": original + "s", "same.bin": original + "x", "old.bin": original + "y"}
		trip.committed = []string{"edited.bin", "staged.bin", "same.bin", "old.bin"}
		trip.edit = func(repo string) {
			mustWriteSnapshotFile(t, repo, "edited.bin", original+"edited")
			mustWriteSnapshotFile(t, repo, "staged.bin", original+"staged")
			runGit(t, repo, "add", "staged.bin")
			runGit(t, repo, "mv", "old.bin", "renamed.bin")
			mustWriteSnapshotFile(t, repo, "copy.bin", original)
		}
		manifest := trip.mustSleepCompletely()
		if len(manifest.LeftOut) != 0 {
			t.Fatalf("left out %#v, want nothing", manifest.LeftOut)
		}
		clone := trip.restoreRepository(manifest)
		for path, want := range map[string]string{
			"edited.bin": original + "edited", "staged.bin": original + "staged", "same.bin": original + "x",
			"renamed.bin": original + "y", "copy.bin": original,
		} {
			assertStartupPreservedFile(t, filepath.Join(clone, path), want)
		}
		if status := gitOutput(t, clone, "diff", "--cached", "--name-status", "-M"); status != "R100\told.bin\trenamed.bin\nM\tstaged.bin\nA\tstaged.txt" {
			t.Fatalf("staged changes = %q, want the rename and the edit", status)
		}
	})
}

func TestRenamedCommittedFileSurvivesNextToBigNewFiles(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(8*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		trip.repoFiles = map[string]string{"old.bin": incompressible(1, 5*testMiB), "download.bin": incompressible(2, 4*testMiB)}
		trip.committed = []string{"old.bin"}
		trip.edit = func(repo string) { runGit(t, repo, "mv", "old.bin", "renamed.bin") }
		manifest := trip.mustSleepCompletely()
		if got := importantLeftOut(manifest); !slices.Equal(got, []string{filepath.Join(trip.repo, "download.bin")}) {
			t.Fatalf("left out %q, want only the download", got)
		}
		assertStartupPreservedFile(t, filepath.Join(trip.restoreRepository(manifest), "renamed.bin"), trip.repoFiles["old.bin"])
	})
}

// A name with glob characters used to take other files with it, or to stay in the bundle.
func TestLeftOutFileNamesAreTakenLiterally(t *testing.T) {
	settings := compressedSnapshotConfig(8*testMiB, 64*testMiB)
	settings["entryThresholdBytes"] = testMiB
	forEachSnapshotRuntime(t, settings, func(t *testing.T, trip *sleepRoundTrip) {
		trip.repoFiles = map[string]string{"data[1].sql": incompressible(1, 2*testMiB), "data1.sql": "keep me", "*.txt": incompressible(2, 2*testMiB), "a.txt": "keep me too"}
		trip.staged = []string{"data1.sql", "a.txt"}
		manifest := trip.mustSleepCompletely()
		if manifest.Artifacts["wip"].SizeBytes > testMiB || len(importantLeftOut(manifest)) != 2 {
			t.Fatalf("bundle %d bytes, left out %#v", manifest.Artifacts["wip"].SizeBytes, manifest.LeftOut)
		}
		clone := trip.restoreRepository(manifest)
		assertStartupPreservedFile(t, filepath.Join(clone, "data1.sql"), "keep me")
		assertStartupPreservedFile(t, filepath.Join(clone, "a.txt"), "keep me too")
		assertAbsent(t, filepath.Join(clone, "data[1].sql"))
		if staged := gitOutput(t, clone, "diff", "--cached", "--name-only", "--", "data1.sql", "a.txt"); staged != "a.txt\ndata1.sql" {
			t.Fatalf("staged = %q, want both small files still staged", staged)
		}
	})
}

func TestStagedVersionOverTheLimitIsNotLostWorkWhenTheFileOnDiskIsSaved(t *testing.T) {
	settings := compressedSnapshotConfig(8*testMiB, 64*testMiB)
	settings["entryThresholdBytes"] = testMiB
	forEachSnapshotRuntime(t, settings, func(t *testing.T, trip *sleepRoundTrip) {
		trip.repoFiles = map[string]string{"report.csv": incompressible(1, 2*testMiB)}
		trip.staged = []string{"report.csv"}
		trip.edit = func(repo string) { mustWriteSnapshotFile(t, repo, "report.csv", "trimmed") }
		manifest := trip.mustSleepCompletely()
		if len(manifest.LeftOut) != 0 {
			t.Fatalf("left out %#v, want nothing", manifest.LeftOut)
		}
		assertStartupPreservedFile(t, filepath.Join(trip.restoreRepository(manifest), "report.csv"), "trimmed")
	})
}

// Git stores copies once, so leaving out one copy gains nothing.
func TestCopiesOfOneFileAreCountedOnce(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(10*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		copied, kept := incompressible(1, 6*testMiB), incompressible(2, 5*testMiB)
		trip.repoFiles = map[string]string{"kept.bin": kept}
		var want []string
		for _, name := range "abcdefghijkl" {
			trip.repoFiles["copies/"+string(name)] = copied
		}
		manifest := trip.mustSleepCompletely()
		for _, name := range "abcdefghijkl" {
			want = append(want, filepath.Join(trip.repo, "copies", string(name)))
		}
		if got := importantLeftOut(manifest); !slices.Equal(got, want) {
			t.Fatalf("left out %q, want the twelve copies", got)
		}
		assertStartupPreservedFile(t, filepath.Join(trip.restoreRepository(manifest), "kept.bin"), kept)
	})
}

func TestManySmallNewFilesAreNotGivenUpForTheConversation(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(8*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		writeNestedHomeFile(t, trip.home, ".codex/sessions/long.jsonl", incompressibleJSONL(1, 7*testMiB))
		trip.repoFiles = make(map[string]string)
		for index := range 100 {
			trip.repoFiles[fmt.Sprintf("src/%03d.ts", index)] = incompressible(int64(100+index), 24*1024)
		}
		manifest := trip.sleep()
		if manifest.Status != "degraded" || len(importantLeftOut(manifest)) != 0 {
			t.Fatalf("manifest = %s, left out %#v, want all source files and no conversation", manifest.Status, manifest.LeftOut)
		}
		clone := trip.restoreRepository(manifest)
		for path, contents := range trip.repoFiles {
			assertStartupPreservedFile(t, filepath.Join(clone, path), contents)
		}
	})
}

// A folder of small downloads that cannot be saved even alone does not cost the conversation too.
func TestSmallFilesAreLeftOutWhenTheRepositoryCannotFitAlone(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(4*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		trip.repoFiles = map[string]string{"notes.txt": "keep me"}
		for index := range 600 {
			trip.repoFiles[fmt.Sprintf("images/%03d.png", index)] = incompressible(int64(1000+index), 10*1024)
		}
		manifest := trip.mustSleepCompletely()
		if len(importantLeftOut(manifest)) == 0 {
			t.Fatal("nothing left out, want some images left out")
		}
		assertStartupPreservedFile(t, filepath.Join(trip.restoreRepository(manifest), "notes.txt"), "keep me")
		trip.wake()
	})
}

func TestNothingFitsWhenNoRoomIsLeft(t *testing.T) {
	repo := initSnapshotTestRepo(t)
	mustWriteSnapshotFile(t, repo, "new.txt", "work")
	for _, room := range []int64{0, -1} {
		s := &Server{config: &config.Config{Role: config.RoleStandalone}}
		if _, path, _, err := s.createWIPBundleWithGitState(context.Background(), repo, testMiB, &snapshotWIPFit{maxBytes: room}, nil); !errors.Is(err, errSnapshotBundleTooBig) || path != "" {
			t.Fatalf("room %d: path %q err %v, want the bundle refused", room, path, err)
		}
	}
}

// A file that was moved and then edited is not the file Git has, but leaving it out deletes it.
func TestMovedAndEditedCommittedFileIsNeverLeftOut(t *testing.T) {
	for _, limit := range []int64{3 * testMiB, 8 * testMiB} { // over the per-file limit, and not
		for name, move := range map[string][]string{"staged": {"mv", "old.bin", "moved.bin"}, "new name staged": {"add", "moved.bin"}, "on disk": nil} {
			t.Run(fmt.Sprintf("%s/%d", name, limit), func(t *testing.T) {
				settings := compressedSnapshotConfig(8*testMiB, 64*testMiB)
				settings["entryThresholdBytes"] = limit
				forEachSnapshotRuntime(t, settings, func(t *testing.T, trip *sleepRoundTrip) { movedAndEditedCommittedFileCapture(t, trip, name, move) })
			})
		}
	}
}

// The download would push the repository over the whole budget. Leaving it out is enough.
func TestBigDownloadDoesNotTakeSmallFilesWithIt(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(8*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		writeNestedHomeFile(t, trip.home, ".codex/sessions/long.jsonl", incompressibleJSONL(1, 7*testMiB))
		trip.repoFiles = map[string]string{"download.bin": incompressible(2, 7*testMiB)}
		for index := range 100 {
			trip.repoFiles[fmt.Sprintf("src/%03d.ts", index)] = incompressible(int64(100+index), 24*1024)
		}
		manifest := trip.sleep()
		if got := importantLeftOut(manifest); !slices.Equal(got, []string{filepath.Join(trip.repo, "download.bin")}) {
			t.Fatalf("left out %d files, want only the download", len(got))
		}
		assertStartupPreservedFile(t, filepath.Join(trip.restoreRepository(manifest), "src/042.ts"), trip.repoFiles["src/042.ts"])
	})
}

// Once small files have to go, a smaller second bundle does not protect them again.
func TestSecondBundleStillKnowsTheRepositoryCannotFitAlone(t *testing.T) {
	repo := initSnapshotTestRepo(t)
	mustWriteSnapshotFile(t, repo, "small.txt", "work")
	runGit(t, repo, "add", "small.txt")
	git := standaloneSnapshotGitWithInput(repo)
	fit := &snapshotWIPFit{maxBytes: 4 * testMiB, totalBytes: 5 * testMiB}
	var dropped []snapshotNewFile
	for _, size := range []int64{6 * testMiB, 4*testMiB + 1} {
		if err := fit.check(context.Background(), git, size, nil); !errors.Is(err, errSnapshotBundleTooBig) {
			t.Fatal(err)
		}
		dropped = fit.dropBiggest()
	}
	if len(dropped) != 1 || dropped[0].path != "small.txt" {
		t.Fatalf("dropped %#v, want the small file", dropped)
	}
}

// A credential file is never saved, so it is not lost work either.
func TestStagedCredentialOverTheLimitIsNotReported(t *testing.T) {
	repo := initSnapshotTestRepo(t)
	t.Setenv("CODEX_HOME", filepath.Join(repo, ".codex-state"))
	t.Setenv("CLAUDE_CONFIG_DIR", "")
	t.Setenv("XDG_DATA_HOME", filepath.Join(t.TempDir(), "data"))
	mustWriteSnapshotFile(t, repo, "notes.txt", "keep me")
	writeNestedHomeFile(t, repo, ".codex-state/auth.json", incompressible(1, 4096))
	runGit(t, repo, "add", "-A")
	_, path, skipped, err := createWIPBundle(context.Background(), repo, 1024)
	if err != nil || path == "" || len(skipped) != 0 {
		t.Fatalf("path %q, skipped %#v, err %v; want a bundle and nothing reported", path, skipped, err)
	}
}

func TestSubagentFilesBelongToTheConversation(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(12*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		trip.agentType = "claude-code"
		subagent := incompressible(1, 9*testMiB) + "\n"
		writeNestedHomeFile(t, trip.home, ".claude/projects/-w/acp-1.jsonl", "conversation\n")
		writeNestedHomeFile(t, trip.home, ".claude/projects/-w/acp-1/subagents/agent-7.jsonl", subagent)
		writeNestedHomeFile(t, trip.home, ".claude/projects/-w/acp-0.jsonl", incompressibleJSONL(2, 8*testMiB))
		manifest := trip.mustSleepCompletely()
		if got := leftOutPaths(manifest.LeftOut); !slices.Equal(got, []string{"~/.claude/projects/-w/acp-0.jsonl"}) {
			t.Fatalf("left out %q, want only the older conversation", got)
		}
		assertStartupPreservedFile(t, filepath.Join(trip.wake(), ".claude/projects/-w/acp-1/subagents/agent-7.jsonl"), subagent)
	})
}

func TestRepositoryWinsWhenTheConversationDoesNotFit(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(10*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		// Two chunks of small conversation files: the first fills most of the budget.
		for _, name := range []string{"a", "b", "c"} {
			writeNestedHomeFile(t, trip.home, ".codex/sessions/"+name+".jsonl", incompressibleJSONL(int64(name[0]), 7*testMiB))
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
	settings := compressedSnapshotConfig(6*testMiB, 64*testMiB)
	settings["entryThresholdBytes"] = 7 * testMiB
	forEachSnapshotRuntime(t, settings, func(t *testing.T, trip *sleepRoundTrip) {
		writeNestedHomeFile(t, trip.home, ".codex/sessions/long.jsonl", incompressibleJSONL(1, 3*testMiB))
		trip.repoFiles = map[string]string{"committed.bin": incompressible(2, 4*testMiB), "huge.bin": incompressible(3, 5*testMiB), "over-limit.bin": incompressible(4, 8*testMiB)}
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
		if got := importantLeftOut(manifest); !slices.Equal(got, []string{filepath.Join(trip.repo, "over-limit.bin"), filepath.Join(trip.repo, "huge.bin")}) {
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
				current := incompressible(1, 10*testMiB) + "\n"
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

// Going back in a Codex thread leaves its first rollout behind and continues in a suffixed one.
// Both belong to the conversation; a rollout of a thread whose ID only starts the same does not.
func TestEveryRolloutOfTheCodexThreadIsTheConversation(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(12*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		const dir = ".codex/sessions/2026/12/"
		first, current, other := dir+"rollout-2026-12-25-acp-1.jsonl", dir+"rollout-2026-12-26-acp-1_7.jsonl", dir+"rollout-2026-12-24-acp-12.jsonl"
		content := incompressible(1, 10*testMiB) + "\n"
		writeNestedHomeFile(t, trip.home, first, "first part\n")
		writeNestedHomeFile(t, trip.home, current, content)
		writeNestedHomeFile(t, trip.home, other, incompressible(2, 9*testMiB))
		manifest := trip.mustSleepCompletely()
		if got := leftOutPaths(manifest.LeftOut); !slices.Equal(got, []string{"~/" + other}) {
			t.Fatalf("left out %q, want only the other thread", got)
		}
		home := trip.wake()
		assertStartupPreservedFile(t, filepath.Join(home, first), "first part\n")
		assertStartupPreservedFile(t, filepath.Join(home, current), content)
	})
}

func TestOldConversationOverThePerFileLimitDoesNotCostTheSleep(t *testing.T) {
	settings := compressedSnapshotConfig(64*testMiB, 64*testMiB)
	settings["entryThresholdBytes"] = 8 * testMiB
	forEachSnapshotRuntime(t, settings, func(t *testing.T, trip *sleepRoundTrip) {
		writeNestedHomeFile(t, trip.home, ".codex/sessions/rollout-acp-1.jsonl", "conversation\n")
		writeNestedHomeFile(t, trip.home, ".codex/sessions/rollout-old.jsonl", incompressibleJSONL(1, 9*testMiB))
		manifest := trip.mustSleepCompletely()
		if got := leftOutPaths(manifest.LeftOut); !slices.Equal(got, []string{"~/.codex/sessions/rollout-old.jsonl"}) || len(importantLeftOut(manifest)) != 0 {
			t.Fatalf("left out %#v, want the old conversation, unimportant", manifest.LeftOut)
		}
	})
}

// Changes to committed files are never given up: a wake would delete or undo them.
func TestChangedCommittedFileThatDoesNotFitStopsTheSleep(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(4*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		trip.repoFiles = map[string]string{"tracked.bin": "small"}
		trip.committed = []string{"tracked.bin"}
		trip.edit = func(repo string) {
			mustWriteSnapshotFile(t, repo, "tracked.bin", incompressible(1, 6*testMiB))
		}
		if manifest := trip.sleep(); manifest.Status != "degraded" || len(manifest.LeftOut) != 0 {
			t.Fatalf("manifest = %s, left out %#v, want the change to stop the sleep", manifest.Status, manifest.LeftOut)
		}
	})
}

func TestStagedVersionIsLeftOutTogetherWithTheFileOnDisk(t *testing.T) {
	settings := compressedSnapshotConfig(4*testMiB, 64*testMiB)
	settings["entryThresholdBytes"] = 8 * testMiB
	forEachSnapshotRuntime(t, settings, func(t *testing.T, trip *sleepRoundTrip) {
		trip.repoFiles = map[string]string{"report.csv": incompressible(1, 6*testMiB), "notes.txt": "keep me"}
		trip.staged = []string{"report.csv"}
		trip.edit = func(repo string) { mustWriteSnapshotFile(t, repo, "report.csv", "trimmed") }
		manifest := trip.mustSleepCompletely()
		if got := importantLeftOut(manifest); !slices.Equal(got, []string{filepath.Join(trip.repo, "report.csv")}) {
			t.Fatalf("left out %q, want the file with the big staged version", got)
		}
		assertStartupPreservedFile(t, filepath.Join(trip.restoreRepository(manifest), "notes.txt"), "keep me")
	})
}

func TestUnrecognizedConversationKeepsAllHarnessStateRequired(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(12*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		// No file is named after the session, so nothing says which of these a wake needs.
		writeNestedHomeFile(t, trip.home, ".codex/sessions/one.jsonl", incompressibleJSONL(1, 9*testMiB))
		writeNestedHomeFile(t, trip.home, ".codex/sessions/two.jsonl", incompressibleJSONL(2, 9*testMiB))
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

func movedAndEditedCommittedFileCapture(t *testing.T, trip *sleepRoundTrip, name string, move []string) {
	edited := incompressible(1, 5*testMiB) + "edited"
	trip.repoFiles = map[string]string{"old.bin": edited[:5*testMiB], "download.bin": incompressible(2, 4*testMiB)}
	trip.committed = []string{"old.bin"}
	trip.edit = func(repo string) {
		if name == "staged" {
			runGit(t, repo, move...)
		} else {
			if err := os.Remove(filepath.Join(repo, "old.bin")); err != nil {
				t.Fatal(err)
			}
		}
		mustWriteSnapshotFile(t, repo, "moved.bin", edited)
		if name == "new name staged" {
			runGit(t, repo, move...)
		}
	}
	manifest := trip.mustSleepCompletely()
	if got := importantLeftOut(manifest); !slices.Equal(got, []string{filepath.Join(trip.repo, "download.bin")}) {
		t.Fatalf("left out %q, want only the download", got)
	}
	assertStartupPreservedFile(t, filepath.Join(trip.restoreRepository(manifest), "moved.bin"), edited)
}
