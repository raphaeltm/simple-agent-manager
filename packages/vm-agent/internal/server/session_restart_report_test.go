package server

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strconv"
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

// The record keeps one more cut-off turn than the highest continuation limit an admin can set, so
// SAM's count (this turn plus the earlier ones) can pass that limit and stop the chat. The limit's
// maximum is read from the API's setting definition, so raising it alone fails here.
func TestRememberedCutOffTurnsOutlastTheHighestLimit(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "apps", "api", "src", "services", "admin-settings-agent-restart-definitions.ts"))
	if err != nil {
		t.Fatal(err)
	}
	match := regexp.MustCompile(`'chat\.restartContinuationLimit'[^}]*max:\s*(\d+)`).FindSubmatch(raw)
	if match == nil {
		t.Fatal("could not find the maximum of chat.restartContinuationLimit")
	}
	highest, _ := strconv.Atoi(string(match[1]))
	if highest < 1 || maxCutOffTurns <= highest {
		t.Fatalf("the agent keeps %d cut-off turns; the highest limit is %d, so it could never stop a chat", maxCutOffTurns, highest)
	}
	s := &Server{}
	remembered := &rememberedSession{}
	for turn := int64(1); turn <= 25; turn++ {
		remembered.TurnStartedAt = turn
		if !s.rememberCutOff(remembered) {
			t.Fatalf("turn %d was not recorded as cut off", turn)
		}
	}
	if got := len(remembered.CutOffTurns); got != 21 {
		t.Fatalf("kept %d cut-off turns, want 21", got)
	}
	if first, last := remembered.CutOffTurns[0], remembered.CutOffTurns[20]; first != 5 || last != 25 {
		t.Fatalf("kept turns %d..%d, want the newest 5..25", first, last)
	}
	if remembered.UnreportedCutOff != 25 || remembered.TurnStartedAt != 0 {
		t.Fatalf("latest cut-off %d, running turn %d", remembered.UnreportedCutOff, remembered.TurnStartedAt)
	}
}
