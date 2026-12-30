package server

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// A save that runs out of room keeps the current conversation and drops other agent state
// (task 2026-12-28-sleep-save-size-admin-setting). A production chat failed three sleeps: about
// 770 MB of agent state did not fit, and the conversation log was the file that was left out.

type conversationFirstCase struct {
	agentType    string
	conversation string // names acp-1, the session the round trip sleeps
	helpers      string // a harness folder that holds other state
}

var conversationFirstCases = []conversationFirstCase{
	{"claude-code", ".claude/projects/-w/acp-1.jsonl", ".claude/file-history"},
	{"openai-codex", ".codex/sessions/2026/12/rollout-2026-12-28-acp-1.jsonl", ".codex/log"},
}

// wakeWhatWasSaved restores a save that may have lost agent state into an empty HOME.
func (trip *sleepRoundTrip) wakeWhatWasSaved() string {
	trip.t.Helper()
	home := trip.t.TempDir()
	isolateStartupSnapshotHome(trip.t, home)
	trip.restoreHome()
	return home
}

// sleepWithMoreAgentStateThanFits saves a conversation next to helper files that do not all fit,
// wakes it, and returns the helper files the save lost.
func sleepWithMoreAgentStateThanFits(t *testing.T, trip *sleepRoundTrip, tc conversationFirstCase, conversation string, helpers int) []string {
	t.Helper()
	trip.agentType = tc.agentType
	conversation += "\n" // Synthetic payload still ends at a JSONL record boundary.
	writeNestedHomeFile(t, trip.home, tc.conversation, conversation)
	folder := filepath.Dir(filepath.Join(trip.home, tc.conversation))
	if err := os.Chmod(folder, 0o700); err != nil {
		t.Fatal(err)
	}
	for index := range helpers {
		writeNestedHomeFile(t, trip.home, fmt.Sprintf("%s/%02d.bin", tc.helpers, index), incompressible(int64(100+index), testMiB))
	}

	manifest := trip.sleep()
	var lost []string
	for _, entry := range manifest.Skipped {
		if entry.Path == "~/"+tc.conversation {
			t.Errorf("lost the conversation %q (%s), want other agent state lost instead", entry.Path, entry.Reason)
		}
		if strings.HasPrefix(entry.Path, "~/"+tc.helpers+"/") {
			lost = append(lost, entry.Path)
		}
	}
	// Without this the case would not have run out of room, and would prove nothing.
	if manifest.Status != "degraded" || len(lost) == 0 {
		t.Fatalf("manifest = %s/%s, lost %v; want a save that ran out of room", manifest.Status, manifest.Degradation, lost)
	}

	home := trip.wakeWhatWasSaved()
	assertStartupPreservedFile(t, filepath.Join(home, tc.conversation), conversation)
	restored := filepath.Dir(filepath.Join(home, tc.conversation))
	if info, err := os.Stat(restored); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("conversation folder restored as %v (%v), want its saved mode 0700", info.Mode(), err)
	}
	return lost
}

// The conversation is a large file. Large files used to go last, after every small file.
func TestSleepKeepsALargeConversationWhenAgentStateDoesNotFit(t *testing.T) {
	for _, tc := range conversationFirstCases {
		t.Run(tc.agentType, func(t *testing.T) {
			forEachSnapshotRuntime(t, compressedSnapshotConfig(12*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
				sleepWithMoreAgentStateThanFits(t, trip, tc, incompressible(1, 9*testMiB), 10)
			})
		})
	}
}

// The conversation is a small file. It used to share a group with its neighbours in the listing,
// and the whole group was dropped when it did not fit.
func TestSleepKeepsASmallConversationWhenAgentStateDoesNotFit(t *testing.T) {
	for _, tc := range conversationFirstCases {
		t.Run(tc.agentType, func(t *testing.T) {
			forEachSnapshotRuntime(t, compressedSnapshotConfig(4*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
				lost := sleepWithMoreAgentStateThanFits(t, trip, tc, incompressible(1, testMiB), 6)
				if len(lost) < 6 {
					t.Fatalf("lost %v, want all six helper files: they are one group", lost)
				}
			})
		})
	}
}

// A conversation that is larger than the whole save cannot be kept. The save must say so by name,
// so the chat is not put to sleep as if nothing were lost.
func TestSleepNamesAConversationThatCannotFitAsLost(t *testing.T) {
	for _, tc := range conversationFirstCases {
		t.Run(tc.agentType, func(t *testing.T) {
			forEachSnapshotRuntime(t, compressedSnapshotConfig(4*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
				trip.agentType = tc.agentType
				writeNestedHomeFile(t, trip.home, tc.conversation, incompressible(1, 6*testMiB))
				manifest := trip.sleep()
				named := slices.ContainsFunc(manifest.Skipped, func(entry snapshotSkippedEntry) bool {
					return entry.Path == "~/"+tc.conversation
				})
				if manifest.Status != "degraded" || !named {
					t.Fatalf("manifest = %s/%s skipped %#v, want the conversation named as lost", manifest.Status, manifest.Degradation, manifest.Skipped)
				}
			})
		})
	}
}

// Another agent's folder can be a root of its own, saved before HOME. Its files must not take the
// room of a conversation that lives in HOME.
func TestSleepSavesTheConversationBeforeAnotherAgentFolder(t *testing.T) {
	forEachSnapshotRuntime(t, compressedSnapshotConfig(4*testMiB, 64*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		const conversationPath, otherFolder = ".claude/projects/-w/acp-1.jsonl", "work/codex"
		trip.agentType = "claude-code"
		conversation := incompressible(1, 2*testMiB) + "\n"
		writeNestedHomeFile(t, trip.home, conversationPath, conversation)
		t.Setenv("CODEX_HOME", filepath.Join(trip.home, otherFolder))
		for index := range 3 {
			writeNestedHomeFile(t, trip.home, fmt.Sprintf("%s/log/%02d.bin", otherFolder, index), incompressible(int64(200+index), testMiB))
		}

		manifest := trip.sleep()
		lost := 0
		for _, entry := range manifest.Skipped {
			if strings.HasSuffix(entry.Path, ".jsonl") {
				t.Errorf("lost the conversation %q (%s), want the other agent's files lost instead", entry.Path, entry.Reason)
			}
			if strings.HasSuffix(entry.Path, ".bin") {
				lost++
			}
		}
		// Without this the case would not have run out of room, and would prove nothing.
		if manifest.Status != "degraded" || lost != 3 {
			t.Fatalf("manifest = %s/%s skipped %#v, want the three files of the other agent lost", manifest.Status, manifest.Degradation, manifest.Skipped)
		}

		home := t.TempDir()
		isolateStartupSnapshotHome(t, home)
		t.Setenv("CODEX_HOME", filepath.Join(home, otherFolder))
		trip.restoreHome()
		assertStartupPreservedFile(t, filepath.Join(home, conversationPath), conversation)
	})
}

// The control plane sends the save limit. The agent's own fallback is 100 MiB, so a save above
// that only works if the delivered limit is the one applied, at sleep and again at wake.
func TestSleepAndWakeUseTheDeliveredLimitAboveTheAgentFallback(t *testing.T) {
	if testing.Short() {
		t.Skip("saves and restores more than 100 MiB")
	}
	const size = defaultSnapshotTotalBudgetBytes + 4*testMiB
	forEachSnapshotRuntime(t, compressedSnapshotConfig(size+16*testMiB, 256*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
		trip.agentType = "claude-code"
		conversation := incompressible(1, int(size)) + "\n"
		writeNestedHomeFile(t, trip.home, ".claude/projects/-w/acp-1.jsonl", conversation)
		manifest := trip.mustSleepCompletely()
		if saved := manifest.Artifacts["home"].SizeBytes; saved <= defaultSnapshotTotalBudgetBytes {
			t.Fatalf("home archive is %d bytes, want it above the agent's %d byte fallback", saved, defaultSnapshotTotalBudgetBytes)
		}
		assertStartupPreservedFile(t, filepath.Join(trip.wake(), ".claude/projects/-w/acp-1.jsonl"), conversation)
	})
}

func planGroupFiles(groups []*snapshotHomeGroup) [][]string {
	var files [][]string
	for _, group := range groups {
		var rels []string
		for _, entry := range group.entries {
			rels = append(rels, entry.rel)
		}
		files = append(files, rels)
	}
	return files
}

func TestRequiredPlanPutsTheConversationFirst(t *testing.T) {
	const chunk = snapshotRequiredChunkBytes
	dir := func(rel string) snapshotInventoryEntry { return snapshotInventoryEntry{kind: "d", rel: rel} }
	file := func(rel string, size int64) snapshotInventoryEntry {
		return snapshotInventoryEntry{kind: "f", rel: rel, size: size}
	}
	// The order a listing gives: folders before what is in them, names sorted.
	entries := []snapshotInventoryEntry{
		dir(".codex"),
		file(".codex/config.toml", 100),
		dir(".codex/log"),
		file(".codex/log/big.log", chunk),
		file(".codex/log/small.log", 200),
		dir(".codex/sessions"),
		dir(".codex/sessions/2026"),
		file(".codex/sessions/2026/rollout-2026-12-27-acp-1.jsonl", 2*chunk),
		file(".codex/sessions/2026/rollout-2026-12-28-acp-1_2.jsonl", 300),
		file(".codex/sessions/2026/rollout-2026-12-01-acp-0.jsonl", 400),
		dir(".codex/sessions/acp-1"),
		file(".codex/sessions/acp-1/helper-big.jsonl", chunk+1),
		file(".codex/sessions/acp-1/helper-small.jsonl", 500),
	}
	conversation := &snapshotConversation{agentType: "openai-codex", acpSessionID: "acp-1"}

	plan := planRequiredSnapshotGroups(snapshotArchiveRoot{}, entries, 64*chunk, conversation)
	want := [][]string{
		{".codex", ".codex/sessions", ".codex/sessions/2026"},     // the folders the conversation is in
		{".codex/sessions/2026/rollout-2026-12-28-acp-1_2.jsonl"}, // the conversation, smallest first
		{".codex/sessions/2026/rollout-2026-12-27-acp-1.jsonl"},
		{".codex/config.toml", ".codex/log", ".codex/log/small.log", ".codex/sessions/2026/rollout-2026-12-01-acp-0.jsonl",
			".codex/sessions/acp-1", ".codex/sessions/acp-1/helper-small.jsonl"},
		{".codex/sessions/acp-1/helper-big.jsonl"}, // a large file of the conversation's helpers
	}
	if got := planGroupFiles(plan.groups); !slices.EqualFunc(got, want, slices.Equal) {
		t.Fatalf("groups = %q\nwant     %q", got, want)
	}
	if got := planGroupFiles(plan.others); !slices.EqualFunc(got, [][]string{{".codex/log/big.log"}}, slices.Equal) {
		t.Fatalf("optional large files = %q, want only the log that is not this conversation", got)
	}
	if plan.groups[0].bytes != 0 || plan.groups[0].files != 0 {
		t.Fatalf("folder group counts %d bytes in %d files, want none", plan.groups[0].bytes, plan.groups[0].files)
	}
	// Every entry is saved once: a second copy of a name makes the archive invalid.
	seen := make(map[string]int)
	for _, group := range slices.Concat(plan.groups, plan.others) {
		for _, entry := range group.entries {
			seen[entry.rel]++
		}
	}
	for _, entry := range entries {
		if seen[entry.rel] != 1 {
			t.Errorf("%s is planned %d times, want once", entry.rel, seen[entry.rel])
		}
	}

	// Nothing names the conversation: every large file is needed, and the listing order stays.
	unknown := planRequiredSnapshotGroups(snapshotArchiveRoot{}, entries, 64*chunk, nil)
	want = [][]string{
		{".codex", ".codex/config.toml", ".codex/log", ".codex/log/small.log", ".codex/sessions", ".codex/sessions/2026",
			".codex/sessions/2026/rollout-2026-12-28-acp-1_2.jsonl", ".codex/sessions/2026/rollout-2026-12-01-acp-0.jsonl",
			".codex/sessions/acp-1", ".codex/sessions/acp-1/helper-small.jsonl"},
		{".codex/log/big.log"},
		{".codex/sessions/acp-1/helper-big.jsonl"},
		{".codex/sessions/2026/rollout-2026-12-27-acp-1.jsonl"},
	}
	if got := planGroupFiles(unknown.groups); !slices.EqualFunc(got, want, slices.Equal) || len(unknown.others) != 0 {
		t.Fatalf("without a named conversation groups = %q, optional %q\nwant %q and none optional", got, planGroupFiles(unknown.others), want)
	}

	// A conversation over the per-file limit cannot be saved at all, first or not.
	limited := planRequiredSnapshotGroups(snapshotArchiveRoot{}, entries, chunk+2, conversation)
	if !limited.tooBig || len(limited.skipped) != 1 || limited.skipped[0].Path != "~/.codex/sessions/2026/rollout-2026-12-27-acp-1.jsonl" {
		t.Fatalf("over the per-file limit: tooBig %v, skipped %#v; want the large conversation file named as lost", limited.tooBig, limited.skipped)
	}
}
