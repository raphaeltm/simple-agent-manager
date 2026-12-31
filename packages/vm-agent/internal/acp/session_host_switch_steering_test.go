package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

// A capability probe can precede a browser harness switch. Final steer admission
// must use the replacement ACP initialize, never that earlier probe.
func TestBrowserAgentSwitchRechecksSteeringSafety(t *testing.T) {
	for _, safeType := range []string{"openai-codex", "opencode"} {
		t.Run(safeType, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			installFakeAgentBinary(t, "claude-agent-acp")
			installSwitchOpenCode(t)
			cp := newRestartControlPlane(t)
			host := newRestartTestHost(t, cp, newFakeACPServer(false, false), &restartContextProbe{})
			t.Cleanup(host.Stop)
			host.config.VerifyCodexRuntime = acceptCodexRuntime
			host.config.SteerTimeout = 300 * time.Millisecond
			agents := make(chan *steerFakeAgent, 2)
			host.config.StartProcess = func(startup *agentStartup) (agentProcess, error) {
				process, reader, writer := newFakeAgentProcess(time.Now(), true)
				agents <- newSwitchSteerAgent(reader, writer, startup.info.command)
				return process, nil
			}
			gateway := &Gateway{host: host}
			selectBrowserSteerAgent(t, gateway, safeType)
			safe := &steerHarness{host: host, agent: <-agents, completions: make(chan promptCompletion, 4)}
			host.config.OnPromptComplete = func(reason string, err error) { safe.completions <- promptCompletion{stopReason: reason, err: err} }
			if !host.SteeringSupported() {
				t.Fatal("safe adapter lost live steering")
			}
			completeSafeSwitchSteer(t, safe)
			selectBrowserSteerAgent(t, gateway, "claude-code")
			claude := &steerHarness{host: host, agent: <-agents, completions: safe.completions}
			assertSwitchedClaudeRejectsSteer(t, claude)
		})
	}
}

func completeSafeSwitchSteer(t *testing.T, h *steerHarness) {
	t.Helper()
	id, _ := h.startTurn(t)
	done := h.steerAsync("safe notice", "safe-notice", nil)
	request := h.agent.nextSteer(t)
	h.agent.result(request.id, map[string]any{"outcome": "injected"})
	if result := awaitSteer(t, done); result.result.Outcome != SteerInjected || !result.claimed {
		t.Fatalf("safe steer = %+v", result)
	}
	h.agent.result(id, map[string]any{"stopReason": "end_turn"})
	h.nextCompletion(t)
}

func assertSwitchedClaudeRejectsSteer(t *testing.T, h *steerHarness) {
	t.Helper()
	id, _ := h.startTurn(t)
	// No new capability probe is required to reject the stale safe decision.
	claimed := false
	result := h.host.Steer("stale-probe notice", "claude-notice", func(int64) error { claimed = true; return nil })
	if result.Outcome != SteerUnsupported || result.Consumed() || claimed {
		t.Fatalf("switched Claude steer = %+v, claimed=%v", result, claimed)
	}
	if h.host.SteeringSupported() {
		t.Fatal("replacement Claude still advertises live steering")
	}
	h.agent.assertNoSteer(t)
	h.assertNoCompletion(t)
	h.agent.result(id, map[string]any{"stopReason": "end_turn"})
	h.nextCompletion(t)
}

func selectBrowserSteerAgent(t *testing.T, gateway *Gateway, agentType string) {
	t.Helper()
	message, _ := json.Marshal(SelectAgentMessage{Type: MsgSelectAgent, AgentType: agentType})
	gateway.handleMessage(context.Background(), message)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if gateway.host.AgentType() == agentType && gateway.host.Status() == HostReady {
			return
		}
		if gateway.host.Status() == HostError {
			t.Fatalf("browser selection %s failed", agentType)
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("browser selection %s never became ready", agentType)
}

func newSwitchSteerAgent(reader *io.PipeReader, writer *io.PipeWriter, command string) *steerFakeAgent {
	agent := &steerFakeAgent{reader: bufio.NewReader(reader), writer: writer, prompts: make(chan json.RawMessage, 4), steers: make(chan steerRequestSeen, 4), closes: make(chan struct{}, 4)}
	adapter, version := "@agentclientprotocol/codex-acp", "2.1.1-sam-c2.3"
	if strings.Contains(command, "claude") {
		adapter, version = "@agentclientprotocol/claude-agent-acp", "0.102.0"
	}
	if command == "opencode" {
		adapter, version = "OpenCode", "2.2.5-sam-s1"
	}
	go serveSwitchSteerAgent(agent, adapter, version)
	return agent
}

func serveSwitchSteerAgent(agent *steerFakeAgent, adapter, version string) {
	for {
		line, err := agent.reader.ReadBytes('\n')
		if err != nil {
			return
		}
		var request struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params map[string]any  `json:"params"`
		}
		if json.Unmarshal(line, &request) != nil {
			return
		}
		switch request.Method {
		case acpsdk.AgentMethodInitialize:
			agent.result(request.ID, map[string]any{"protocolVersion": acpsdk.ProtocolVersionNumber, "agentCapabilities": map[string]any{}, "authMethods": []any{}, "agentInfo": map[string]any{"name": adapter, "version": version}, "_meta": map[string]any{"steering": map[string]any{"supported": true, "idleBehaviors": []any{"promptRequired"}}}})
		case acpsdk.AgentMethodSessionNew:
			agent.result(request.ID, map[string]any{"sessionId": adapter, "configOptions": []any{}})
		case acpsdk.AgentMethodSessionPrompt:
			agent.prompts <- request.ID
		case steeringMethod:
			agent.steers <- steerRequestSeen{id: request.ID, params: request.Params}
		default:
			if len(request.ID) != 0 {
				agent.result(request.ID, map[string]any{})
			}
		}
	}
}

func installSwitchOpenCode(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	script := "#!/bin/sh\nprintf '%s\\n' 'opencode v" + opencodeVersion + "'\n"
	if err := writeExecFixture(filepath.Join(dir, "opencode"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}
