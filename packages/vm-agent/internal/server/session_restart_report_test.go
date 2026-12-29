package server

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strconv"
	"testing"
	"time"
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
	promptStartedAt := int64(1798000050000)
	for name, body := range map[string]restartReportBody{
		"tryFailed": {Activity: "recovering", NodeID: "node-1", AgentType: "claude-code", AgentRestart: &agentRestartReport{
			StartedAt: 1798000000000, Attempt: 2, ElapsedMs: 41000, Error: "the workspace container is not running",
		}},
		"back": {Activity: "idle", NodeID: "node-1", AgentType: "claude-code", AgentRestart: &agentRestartReport{
			StartedAt: 1798000000000, Attempt: 3, ElapsedMs: 62000, Restored: true,
			CutOffTurn: 1797999990000, CutOffTurns: []int64{1797999000000, 1797999990000},
		}},
		"returnEnded": {Activity: "idle", NodeID: "node-1", AgentType: "claude-code"},
		"backDuringTurn": {Activity: "prompting", PromptStartedAt: &promptStartedAt, NodeID: "node-1", AgentType: "claude-code", AgentRestart: &agentRestartReport{
			StartedAt: 1798000000000, Attempt: 1, ElapsedMs: 4000, Restored: true,
			CutOffTurn: 1797999990000, CutOffTurns: []int64{1797999990000},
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
	var cutAt []int64
	for turn := int64(1); turn <= 25; turn++ {
		remembered.TurnStartedAt = turn
		if !s.rememberCutOff(remembered) {
			t.Fatalf("turn %d was not recorded as cut off", turn)
		}
		cutAt = append(cutAt, remembered.CutOffTurns[len(remembered.CutOffTurns)-1])
		time.Sleep(time.Millisecond) // a distinct time per cut-off, so the kept ones can be told apart
	}
	if got := len(remembered.CutOffTurns); got != 21 {
		t.Fatalf("kept %d cut-off turns, want 21", got)
	}
	if first, last := remembered.CutOffTurns[0], remembered.CutOffTurns[20]; first != cutAt[4] || last != cutAt[24] {
		t.Fatalf("kept cut-offs %d..%d, want the newest 21 (%d..%d)", first, last, cutAt[4], cutAt[24])
	}
	if remembered.UnreportedCutOff != 25 || remembered.TurnStartedAt != 0 {
		t.Fatalf("latest cut-off %d, running turn %d", remembered.UnreportedCutOff, remembered.TurnStartedAt)
	}
}

// SAM counts the cut-offs within its window. A turn that began long before the window and was cut
// off just now must count as now: a turn that started an hour ago, then its continuation, both cut
// off within a minute, are two cut-offs within any window, not one.
func TestACutOffIsRecordedWhenItHappenedNotWhenItsTurnBegan(t *testing.T) {
	s := &Server{}
	before := time.Now().UnixMilli()
	hourAgo := before - time.Hour.Milliseconds()
	remembered := &rememberedSession{TurnStartedAt: hourAgo}
	if !s.rememberCutOff(remembered) {
		t.Fatal("the running turn was not recorded as cut off")
	}
	after := time.Now().UnixMilli()
	if len(remembered.CutOffTurns) != 1 || remembered.CutOffTurns[0] < before || remembered.CutOffTurns[0] > after {
		t.Fatalf("cut-off recorded at %v, want between %d and %d (the turn began at %d)", remembered.CutOffTurns, before, after, hourAgo)
	}
	// The turn's own start still names it, for SAM to continue it once.
	if remembered.UnreportedCutOff != hourAgo {
		t.Fatalf("the cut-off turn is named %d, want its start %d", remembered.UnreportedCutOff, hourAgo)
	}
}
