package server

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

// The agent's side of tests/fixtures/session-snapshot-agent-contract-v1.json. The API tests send
// the same documents through the real manifest schema and the lifecycle-timings route, so a
// renamed or retyped field fails one side or the other (rule 23).
func loadSnapshotAgentContract(t *testing.T) map[string]json.RawMessage {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "tests", "fixtures", "session-snapshot-agent-contract-v1.json"))
	if err != nil {
		t.Fatal(err)
	}
	var contract map[string]json.RawMessage
	if err := json.Unmarshal(data, &contract); err != nil {
		t.Fatal(err)
	}
	return contract
}

func assertSameJSON(t *testing.T, name string, got interface{}, want json.RawMessage) {
	t.Helper()
	encoded, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	var gotValue, wantValue interface{}
	if err := json.Unmarshal(encoded, &gotValue); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(want, &wantValue); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(gotValue, wantValue) {
		t.Fatalf("%s drifted from the shared contract fixture:\n got  %s\n want %s", name, encoded, want)
	}
}

func TestSnapshotAgentContractManifestWithOmittedEntries(t *testing.T) {
	manifest := snapshotManifest{
		Version: 1, ChatSessionID: "chat-1", WorkspaceID: "ws-1", AgentSessionID: "agent-session-1",
		AcpSessionID: "acp-session-1", AgentType: "claude-code", Status: "available", Degradation: "none",
		Skipped: []snapshotSkippedEntry{
			omittedSnapshotEntry("~/.config/pulse/ce960fee8a1f471facc0c2387d33d865-runtime", snapshotOmittedKindSymlink),
			omittedSnapshotEntry("~/agent.sock", snapshotOmittedKindSocket),
			omittedSnapshotEntry("~/agent.fifo", snapshotOmittedKindFIFO),
		},
		Artifacts: map[string]snapshotArtifact{
			"home": {SizeBytes: 4, SHA256: "4ea140588150773ce3aace786aeef7f4049ce100fa649c94fbbddb960f1da942"},
			"wip":  {SizeBytes: 3, SHA256: "32e4caaf6344aea2380a7f150312f351897e2dc23de446b4e9c418298d1cbc97"},
		},
		CreatedAt: "2026-12-10T00:00:00Z",
	}
	applySnapshotOmittedEntries(&manifest)
	assertSameJSON(t, "completeManifestWithOmittedEntries", manifest, loadSnapshotAgentContract(t)["completeManifestWithOmittedEntries"])
}

func TestSnapshotAgentContractManifestWithCompressedHome(t *testing.T) {
	manifest := snapshotManifest{
		Version: 1, ChatSessionID: "chat-1", WorkspaceID: "ws-1", AgentSessionID: "agent-session-1",
		AcpSessionID: "acp-session-1", AgentType: "claude-code", Status: "available", Degradation: "none",
		Skipped: []snapshotSkippedEntry{},
		Artifacts: map[string]snapshotArtifact{
			"home": {
				SizeBytes: 4, SHA256: "4ea140588150773ce3aace786aeef7f4049ce100fa649c94fbbddb960f1da942",
				Compression: snapshotCompressionZstd, UncompressedBytes: 473135469,
			},
		},
		CreatedAt: "2026-12-25T00:00:00Z",
	}
	applySnapshotLeftOut(&manifest, []snapshotLeftOutEntry{
		{Path: "~/locked.txt", Reason: snapshotLeftOutUnreadable},
		{Path: "~/sdk/go1.26.12", Reason: snapshotLeftOutTooBig, SizeBytes: 279275520, Files: 15432},
	})
	assertSameJSON(t, "completeManifestWithCompressedHome", manifest, loadSnapshotAgentContract(t)["completeManifestWithCompressedHome"])
}

func TestSnapshotAgentContractManifestWithImportantFiles(t *testing.T) {
	manifest := snapshotManifest{
		Version: 1, ChatSessionID: "chat-1", WorkspaceID: "ws-1", AgentSessionID: "agent-session-1",
		AcpSessionID: "acp-session-1", AgentType: "claude-code", Status: "available", Degradation: "none",
		Skipped: []snapshotSkippedEntry{},
		Artifacts: map[string]snapshotArtifact{
			"wip": {SizeBytes: 3, SHA256: "32e4caaf6344aea2380a7f150312f351897e2dc23de446b4e9c418298d1cbc97"},
		},
		CreatedAt: "2026-12-26T00:00:00Z",
	}
	applySnapshotLeftOut(&manifest, []snapshotLeftOutEntry{
		{Path: "~/sdk", Reason: snapshotLeftOutTooBig, SizeBytes: 2 << 30, Files: 15432},
		{Path: "/workspaces/repo/model.bin", Reason: snapshotLeftOutTooBig, SizeBytes: 300 << 20, Files: 1, Important: true},
	})
	assertSameJSON(t, "completeManifestWithImportantFiles", manifest, loadSnapshotAgentContract(t)["completeManifestWithImportantFiles"])
}

func TestSnapshotAgentContractDegradedCheckpointTrace(t *testing.T) {
	timings := &lifecycleTimings{
		durations: map[string]int64{"prepare": 800, "home_capture": 500, "home_upload": 120000},
		starts:    map[string]time.Time{},
	}
	payload := snapshotLifecycleTimingPayload(timings, snapshotTraceOperation(snapshotPurposeCheckpoint), "chat-1", nil, &snapshotTraceDegradation{
		failedPhase: "home_upload",
		reason:      `snapshot degraded (home-skipped): $HOME: Put "https://acct.r2.cloudflarestorage.com/session-snapshots/chat-1/gen/home.tar?X-Amz-Signature=deadbeef": net/http: timeout awaiting response headers`,
	})
	assertSameJSON(t, "degradedCheckpointTrace", payload, loadSnapshotAgentContract(t)["degradedCheckpointTrace"])
}
