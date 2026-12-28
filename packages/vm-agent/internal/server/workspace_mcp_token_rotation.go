package server

// SAM MCP token rotation after a workspace callback generation rotation.
//
// When the control plane reactivates a workspace ID (VM restart or rebuild) it
// rotates the workspace's callback generation, which revokes every credential of
// the previous runtime, including the per-session sam-mcp tokens. The restart or
// rebuild request carries the new workspace callback token
// (workspace_reprovision.go). Before provisioning continues, the agent swaps each
// session's sam-mcp token for one of the new generation through
// POST /api/workspaces/:id/mcp-token/rotate, authenticated with the new
// workspace callback token and naming the old MCP token in the body.
//
// Sessions are found in both places the agent keeps them: the in-memory map
// (sessions with a live or recently created SessionHost) and SQLite (sessions
// that survived an agent restart). A rotated list is re-registered, which
// persists it, and is handed to a live SessionHost through SetMcpServers.
//
// Live SessionHosts: a rebuild runs from running/recovery/error and reuses an
// already running devcontainer ("Devcontainer already running"), and restart
// from error can find hosts left by a failed rebuild. An agent process keeps the
// credentials it started with, all revoked, so after this rotation the
// provisioning goroutine restarts every running agent process of the workspace
// in place (restartSessionAgentsForWorkspace). The SessionHosts stay registered
// (the control plane's task-liveness probe fails a task whose agent host is
// stopped), and each replacement process reads the rotated list installed here
// through SetMcpServers. A host created while the rotation is in flight gets the
// rotated list through SetMcpServers too. An agent that host starts inside the
// window, after the restart pass, keeps the revoked sam-mcp token (MCP calls
// fail with 401) until it restarts; it holds the new callback token, so it is
// not a retired-runtime process.

import (
	"context"
	"log/slog"
	neturl "net/url"
	"sort"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/mcptoken"
)

// rotateWorkspaceSamMcpTokens rotates every sam-mcp token of the workspace's
// sessions. It runs synchronously, first thing in the provisioning goroutine and
// before restartSessionAgentsForWorkspace, under its own
// context.Background()-derived budget: never the request context, which ends
// when the 202 is written (rule 71).
func (s *Server) rotateWorkspaceSamMcpTokens(workspaceID, callbackToken string) {
	callbackToken = strings.TrimSpace(callbackToken)
	if s.config == nil || s.config.ControlPlaneURL == "" || callbackToken == "" || s.controlPlaneCallbacksStopped() {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(),
		positiveDurationOrDefault(s.config.McpTokenRotationBudget, config.DefaultMcpTokenRotationBudget))
	defer cancel()

	sessions := s.workspaceSessionMcpServers(workspaceID)
	sessionIDs := make([]string, 0, len(sessions))
	for sessionID := range sessions {
		sessionIDs = append(sessionIDs, sessionID)
	}
	sort.Strings(sessionIDs)

	rotated := 0
	for _, sessionID := range sessionIDs {
		entries := sessions[sessionID]
		index := samMcpServerIndex(entries)
		if index < 0 || samMcpEntryProxiedLocally(entries[index]) {
			continue
		}
		previous := entries[index].Token
		token, ok := s.samMcpTokenRotator().Rotate(ctx, workspaceID, sessionID, callbackToken, previous)
		if !ok {
			continue
		}
		entries[index].Token = token
		if s.installRotatedSessionMcpServers(workspaceID, sessionID, previous, entries) {
			rotated++
		}
	}
	if rotated > 0 {
		slog.Info("Rotated SAM MCP tokens for the new workspace callback generation",
			"workspace", workspaceID, "sessions", rotated)
	}
}

// samMcpEntryProxiedLocally reports that SAM's entry points at a local SAM tools listener of a trusted
// side outside this agent: on a person's own Linux machine the machine service keeps the chat's
// token, holds the listener inside the slot's network, rotates the token after a restart, and gives
// this agent a stand-in in the token's place (internal/machine/sam_tools.go). SAM refuses the
// stand-in, so this agent must not try to rotate it. The control plane itself only ever sends https
// endpoints for SAM.
func samMcpEntryProxiedLocally(entry acp.McpServerEntry) bool {
	u, err := neturl.Parse(strings.TrimSpace(entry.URL))
	if err != nil || u.Scheme != "http" {
		return false
	}
	host := u.Hostname()
	return host == "127.0.0.1" || host == "localhost"
}

// samMcpServerIndex returns the index of SAM's own MCP server with a token, or
// -1. It uses the agent-visible name resolution, so only the reserved entry at
// index 0 (named or, from an old control plane, the sole unnamed entry) counts:
// a third-party entry claiming the name is never sent to the control plane.
func samMcpServerIndex(entries []acp.McpServerEntry) int {
	for i, name := range acp.ResolveMcpServerNames(entries) {
		if name == acp.SamMcpServerName && strings.TrimSpace(entries[i].Token) != "" {
			return i
		}
	}
	return -1
}

// workspaceSessionMcpServers collects the workspace's session MCP lists from
// SQLite and from memory; memory wins where both have a session. Lists are
// copied so the caller can change tokens without touching shared state.
func (s *Server) workspaceSessionMcpServers(workspaceID string) map[string][]acp.McpServerEntry {
	sessions := map[string][]acp.McpServerEntry{}
	if s.store != nil {
		persisted, err := s.store.ListWorkspaceSessionMcpServers(workspaceID)
		if err != nil {
			slog.Warn("Failed to read persisted MCP servers for token rotation",
				"workspace", workspaceID, "error", err)
		}
		for sessionID, servers := range persisted {
			sessions[sessionID] = fromPersistedMcpServers(servers)
		}
	}
	prefix := workspaceID + ":"
	s.sessionHostMu.Lock()
	for key, entries := range s.sessionMcpServers {
		if sessionID, ok := strings.CutPrefix(key, prefix); ok {
			sessions[sessionID] = append([]acp.McpServerEntry(nil), entries...)
		}
	}
	s.sessionHostMu.Unlock()
	return sessions
}

// installRotatedSessionMcpServers stores a rotated list unless the session's
// in-memory list changed while the rotation was in flight (a newer registration
// wins), updates a live SessionHost in the same critical section that host
// creation reads the map under, and then persists.
func (s *Server) installRotatedSessionMcpServers(workspaceID, sessionID, previousToken string, entries []acp.McpServerEntry) bool {
	hostKey := workspaceID + ":" + sessionID
	s.sessionHostMu.Lock()
	if current, ok := s.sessionMcpServers[hostKey]; ok {
		if index := samMcpServerIndex(current); index < 0 || current[index].Token != previousToken {
			s.sessionHostMu.Unlock()
			slog.Info("Discarded rotated SAM MCP token; the session's MCP servers changed during rotation",
				"workspace", workspaceID, "session", sessionID)
			return false
		}
	}
	if s.sessionMcpServers == nil {
		s.sessionMcpServers = map[string][]acp.McpServerEntry{}
	}
	s.sessionMcpServers[hostKey] = entries
	if host := s.sessionHosts[hostKey]; host != nil {
		host.SetMcpServers(entries)
	}
	s.sessionHostMu.Unlock()
	s.persistSessionMcpServers(workspaceID, sessionID, entries)
	return true
}

// samMcpTokenRotator is the shared rotation client (internal/mcptoken) configured from this agent.
func (s *Server) samMcpTokenRotator() mcptoken.Rotator {
	maxAttempts := s.config.McpTokenRotationMaxAttempts
	if maxAttempts < 1 {
		maxAttempts = config.DefaultMcpTokenRotationMaxAttempts
	}
	return mcptoken.Rotator{
		ControlPlaneURL: s.config.ControlPlaneURL,
		Client:          s.controlPlaneHTTPClient,
		Timeout:         positiveDurationOrDefault(s.config.McpTokenRotationTimeout, config.DefaultMcpTokenRotationTimeout),
		MaxAttempts:     maxAttempts,
		RetryDelay:      positiveDurationOrDefault(s.config.McpTokenRotationRetryDelay, config.DefaultMcpTokenRotationRetryDelay),
	}
}

// positiveDurationOrDefault keeps a hand-built or zero-valued config from turning
// the rotation into a no-op (a zero budget would expire before the first request).
func positiveDurationOrDefault(value, fallback time.Duration) time.Duration {
	if value > 0 {
		return value
	}
	return fallback
}

// samMcpTokenRenewedOutside is the renewal state after a trusted side outside this agent renewed the
// session's token there and answered with the stand-in this agent already holds
// (samMcpEntryProxiedLocally): the running agent already uses the renewed token through the local
// listener, so nothing is installed and nothing restarts.
func (s *Server) samMcpTokenRenewedOutside(candidate samMcpTokenRenewalCandidate, answer samMcpTokenRenewalAnswer, now time.Time) samMcpTokenRenewalState {
	slog.Info("Renewed SAM MCP token held outside this agent",
		"workspace", candidate.workspaceID, "session", candidate.sessionID,
		"expiresAt", answer.expiresAt.UTC().Format(time.RFC3339))
	return samMcpTokenRenewalState{
		token:       candidate.token(),
		expiresAt:   answer.expiresAt,
		nextAttempt: now.Add(s.samMcpTokenNextCheck(answer.nextCheck)),
	}
}
