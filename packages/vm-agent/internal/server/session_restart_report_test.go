package server

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// The API's half of this contract is apps/api/tests/workers/agent-restart-report.test.ts.
func TestRestartReportsHaveTheAgreedShape(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "shared", "tests", "fixtures", "agent-restart-report-contract.json"))
	if err != nil {
		t.Fatal(err)
	}
	var contract map[string]any
	if err := json.Unmarshal(raw, &contract); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]restartReportBody{
		"tryFailed": {Activity: "recovering", NodeID: "node-1", AgentType: "claude-code", AgentRestart: agentRestartReport{
			StartedAt: 1798000000000, Attempt: 2, ElapsedMs: 41000, Error: "the workspace container is not running",
		}},
		"back": {Activity: "idle", NodeID: "node-1", AgentType: "claude-code", AgentRestart: agentRestartReport{
			StartedAt: 1798000000000, Attempt: 3, ElapsedMs: 62000, Restored: true,
			CutOffTurn: 1797999990000, CutOffTurns: []int64{1797999000000, 1797999990000},
		}},
	} {
		sent, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		var got any
		if err := json.Unmarshal(sent, &got); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got, contract[name]) {
			t.Errorf("%s: the agent sends %s, the contract says %v", name, sent, contract[name])
		}
	}
}
