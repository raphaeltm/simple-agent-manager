package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/diagredact"
)

const maxRestartErrorLength = 500

// maxRestartReportDelay bounds the pause between two tries to tell SAM that a chat is back.
const maxRestartReportDelay = time.Minute

// restartReportTries bounds how often SAM is told how a chat came back: 10s, 20s, 40s, then a minute
// each, 7 minutes 10 seconds in all. The chat's activity reports go on regardless.
var restartReportTries = 10

// agentRestartReport tells SAM how a chat is coming back after a restart of this agent. It travels
// with the chat's activity: "recovering" while tries are left; when the chat is back, what its agent
// is doing at that moment; "idle" when it was given up. SAM settles the return on a report that says
// Restored, or on "idle". SAM ends a chat whose agent reports an error, and a given-up chat still has
// its files: the next message starts its agent again.
type agentRestartReport struct {
	// StartedAt (Unix ms) names this return of the chat, so that a repeated report is one event.
	StartedAt int64 `json:"startedAt"`
	// Attempt is 0 when the chat is announced, before host setup.
	Attempt   int    `json:"attempt"`
	ElapsedMs int64  `json:"elapsedMs"`
	Restored  bool   `json:"restored"`
	Error     string `json:"error,omitempty"`
	// CutOffTurn is when the turn started (Unix ms) that the restart cut off. SAM continues it, once.
	CutOffTurn int64 `json:"cutOffTurn,omitempty"`
	// CutOffTurns are when (Unix ms) restarts cut off a turn since the agent last finished one, this
	// cut-off included. SAM counts those within its window.
	CutOffTurns []int64 `json:"cutOffTurns,omitempty"`
}

// restartReportBody is pinned for both sides by
// packages/shared/tests/fixtures/agent-restart-report-contract.json. Without AgentRestart it is the
// plain activity report every agent sends.
type restartReportBody struct {
	Activity        string              `json:"activity"`
	PromptStartedAt *int64              `json:"promptStartedAt,omitempty"`
	NodeID          string              `json:"nodeId"`
	AgentType       string              `json:"agentType"`
	AgentRestart    *agentRestartReport `json:"agentRestart,omitempty"`
}

// restartActivity is the activity a restart report travels with, and when the turn in progress
// began if it is "prompting".
type restartActivity struct {
	activity        string
	promptStartedAt *int64
}

func (s *Server) sendRestartReport(m rememberedSession, activity restartActivity, report agentRestartReport) (int, string, error) {
	return s.sendChatActivity(m, activity, &report)
}

// sendChatActivity reports what a chat's agent is doing, with how the chat is coming back if report
// is set. For an answer that is not a success it also returns what SAM said, shortened and with
// anything that looks like a credential removed, for the log.
func (s *Server) sendChatActivity(m rememberedSession, activity restartActivity, report *agentRestartReport) (int, string, error) {
	if m.ProjectID == "" || s.acpConfig.ControlPlaneURL == "" {
		return http.StatusNoContent, "", nil // nobody to tell
	}
	payload, err := json.Marshal(restartReportBody{Activity: activity.activity, PromptStartedAt: activity.promptStartedAt, NodeID: s.acpConfig.NodeID, AgentType: m.AgentType, AgentRestart: report})
	if err != nil {
		return 0, "", err
	}
	timeout := s.acpConfig.ActivityReportTimeout
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	target := fmt.Sprintf("%s/api/projects/%s/acp-sessions/%s/activity", strings.TrimRight(s.acpConfig.ControlPlaneURL, "/"), url.PathEscape(m.ProjectID), url.PathEscape(m.SessionID))
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(payload))
	if err != nil {
		return 0, "", err
	}
	request.Header.Set("Authorization", "Bearer "+s.callbackTokenForWorkspace(m.WorkspaceID))
	request.Header.Set("Content-Type", "application/json")
	response, err := s.controlPlaneHTTPClient(timeout).Do(request)
	if err != nil {
		return 0, "", err
	}
	defer func() { _ = response.Body.Close() }()
	body, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
	if response.StatusCode < 300 {
		return response.StatusCode, "", nil
	}
	return response.StatusCode, truncateSnapshotText(diagredact.Text(strings.TrimSpace(string(body))), maxRestartErrorLength), nil
}

// noteRestart is for what SAM can do without: the next report says more.
func (s *Server) noteRestart(m rememberedSession, report agentRestartReport) {
	if !s.fullRestartRecovery() {
		return
	}
	if status, answer, err := s.sendRestartReport(m, restartActivity{activity: "recovering"}, report); err != nil || status >= 300 {
		slog.Warn("SAM not told about a chat after a restart", "sessionId", m.SessionID, "attempt", report.Attempt, "status", status, "response", answer, "error", err)
	}
}

// noteReturnEnded tells SAM that a chat announced as coming back will not: its owner stopped it or put
// it to sleep meanwhile. No agent host exists yet, so nothing else ends the "recovering" SAM was
// told. It is a plain "idle", without a restart report: one with Restored false would tell the chat
// that its agent could not be started.
//
// It is repeated like confirmRestart's report, because nothing else replaces that "recovering". The
// first send happens while the caller still holds the chat's return; release gives it up before any
// repeat, so a prompt that brings the chat back meanwhile is not held up. A chat with an agent again
// is not told: its agent reports what it is doing, and a late "idle" would end its turn in SAM.
func (s *Server) noteReturnEnded(m rememberedSession, release func()) {
	defer release()
	if !s.fullRestartRecovery() {
		return
	}
	delay := sessionResumeDelay
	for try := 1; ; try, delay = try+1, min(2*delay, maxRestartReportDelay) {
		status, answer, err := s.sendChatActivity(m, restartActivity{activity: "idle"}, nil)
		if !restartReportRetryable(status, err) {
			if status >= 300 {
				slog.Warn("SAM refused the report that a chat is no longer coming back", "sessionId", m.SessionID, "status", status, "response", answer)
			}
			return
		}
		if try >= restartReportTries {
			slog.Error("SAM was not told that a chat is no longer coming back", "sessionId", m.SessionID, "tries", try, "status", status, "response", answer, "error", err)
			s.appendNodeEvent(m.WorkspaceID, "error", "agent_session.return_end_unreported", "SAM was not told that a chat is no longer coming back after a restart of the VM agent", map[string]interface{}{"sessionId": m.SessionID, "tries": try, "status": status})
			return
		}
		slog.Warn("SAM not told yet that a chat is no longer coming back", "sessionId", m.SessionID, "status", status, "response", answer, "error", err)
		release()
		select {
		case <-s.done:
			return
		case <-time.After(delay):
		}
		s.sessionHostMu.Lock()
		host := s.sessionHosts[m.WorkspaceID+":"+m.SessionID]
		s.sessionHostMu.Unlock()
		if host != nil {
			slog.Info("Chat came back before SAM was told it would not; its agent reports itself", "sessionId", m.SessionID)
			return
		}
	}
}

// restartReportRetryable says whether a report about a chat's return is sent again. A refusal is an
// answer, SAM no longer has the chat then. A 401 is not: the workspace's token may be renewed after
// the restart.
func restartReportRetryable(status int, err error) bool {
	return err != nil || status >= 500 || status == http.StatusRequestTimeout || status == http.StatusTooManyRequests || status == http.StatusUnauthorized
}

// confirmRestart repeats the last report until SAM has it: the turn that was cut off is continued, and
// a chat that was given up says why, only if it arrives. A refusal is an answer too, SAM no longer has
// this chat then. A 401 is not: the workspace's token may be renewed after the restart. A report that
// never arrives leaves the cut-off turn recorded, and the next restart reports it.
//
// host is the chat's agent when it is back, else nil. It takes messages while the report is
// repeated, so each send says what it is doing then: SAM stores the activity a report carries, and a
// repeated "idle" would undo the "prompting" of a message the agent took meanwhile.
//
// It returns the chat's agent as of the last send, for the caller's own report of what it is doing:
// the chat may have been suspended and resumed meanwhile, and an "idle" from the stopped agent would
// end the new one's turn in SAM. Nil means the chat has no agent to report for.
func (s *Server) confirmRestart(name string, m rememberedSession, report agentRestartReport, host *acp.SessionHost) *acp.SessionHost {
	if !s.fullRestartRecovery() {
		return host
	}
	delay := sessionResumeDelay
	for try := 1; ; try, delay = try+1, min(2*delay, maxRestartReportDelay) {
		status, answer, err := s.sendRestartReport(m, restartReportActivity(host), report)
		if !restartReportRetryable(status, err) {
			if status >= 300 {
				slog.Warn("SAM refused the report about a chat after a restart", "sessionId", m.SessionID, "status", status, "response", answer)
			}
			s.changeRememberedSession(m.SessionID, func(remembered *rememberedSession) bool {
				if remembered.UnreportedCutOff != report.CutOffTurn || report.CutOffTurn == 0 {
					return false
				}
				remembered.UnreportedCutOff = 0
				return true
			})
			if report.Restored {
				// The send may take seconds, and the chat may have been suspended and resumed meanwhile.
				s.sessionHostMu.Lock()
				host = s.sessionHosts[m.WorkspaceID+":"+m.SessionID]
				s.sessionHostMu.Unlock()
			}
			return host
		}
		if try >= restartReportTries {
			slog.Error("SAM was not told how a chat came back", "sessionId", m.SessionID, "tries", try, "status", status, "response", answer, "error", err)
			s.appendNodeEvent(m.WorkspaceID, "error", "agent_session.restart_unreported", "SAM was not told how a chat came back after a restart of the VM agent", map[string]interface{}{"sessionId": m.SessionID, "tries": try, "status": status})
			return host
		}
		slog.Warn("SAM not told yet how a chat came back", "sessionId", m.SessionID, "status", status, "response", answer, "error", err)
		select {
		case <-s.done:
			return nil
		case <-time.After(delay):
		}
		latest, gone := s.recallAgain(name, m)
		if gone {
			return nil
		}
		open, _ := s.openSessionHost(latest)
		if !report.Restored && open != nil {
			// A prompt brought the chat back meanwhile, and that return reports itself. Repeating
			// that it could not be started would leave a false notice and an "idle" over its work.
			slog.Info("Chat came back after its return was given up; not repeating that report", "sessionId", m.SessionID)
			return nil
		}
		if report.Restored {
			// The chat may have been suspended and resumed since: the repeat says what its agent is
			// doing now, or an "idle" from the old agent would end the new one's turn in SAM.
			host = open
		}
		if report.CutOffTurn != 0 && latest.UnreportedCutOff != report.CutOffTurn {
			report.CutOffTurn, report.CutOffTurns = 0, nil // a turn finished or the chat stopped since: nothing to continue
		}
	}
}

// restartReportActivity is what a settling report says the chat's agent is doing. Only a turn in
// progress is passed on, with when it began, as the host's own reports do: an agent that fails
// reports that itself, and a settling report must not end a chat that can still be started.
func restartReportActivity(host *acp.SessionHost) restartActivity {
	if host != nil {
		if startedAt, ok := host.ActivePromptStartedAt(); ok {
			epoch := startedAt.UnixMilli()
			return restartActivity{activity: "prompting", promptStartedAt: &epoch}
		}
	}
	return restartActivity{activity: "idle"}
}

func restartErrorText(err error) string {
	return truncateSnapshotText(diagredact.Text(err.Error()), maxRestartErrorLength)
}
