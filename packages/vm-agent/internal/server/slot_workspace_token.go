package server

import (
	"errors"
	"log/slog"
	"strings"

	"github.com/workspace/vm-agent/internal/config"
)

// errSlotWorkspaceTokenMissing is the one condition behind every refusal in this file: a workspace
// slot on someone's own machine holds no workspace token of its own.
var errSlotWorkspaceTokenMissing = errors.New("this workspace has no SAM workspace token on this machine; restart or rebuild it to get a new one")

// Readers name who needed a workspace token, so a refusal says which one it was.
const (
	tokenReaderWorkspaceCallbacks = "workspace_callbacks" // callbackTokenForWorkspace: messages, activity, tasks, git, snapshots
	tokenReaderApprovedCommands   = "approved_commands"
	tokenReaderEviction           = "eviction_snapshot"
	tokenReaderProvisioning       = "workspace_provisioning"
)

// startupTokenAsWorkspaceToken is what a reader of a workspace's callback token falls back to when
// the workspace holds none of its own.
//
// Outside a slot this is the start-up CALLBACK_TOKEN, as it always was: on Instant it is the
// workspace's own token, and on rented VMs workspaces carry their own and never reach it.
//
// In a slot on someone's own machine (config.MachineSlot) the start-up value is the slot secret.
// The machine's broker accepts it for this slot's node calls only (internal/machine/broker.go), SAM
// rejects it everywhere else, and handed to a session host it would become the coding agent's AI
// key. So a slot has no fallback: the reader gets "", and the refusal is recorded once per workspace
// and reader as a machine error, with the condition and the reader and never a token value.
// The slot's workspace token arrives with SAM's create call and with restart and rebuild
// (workspace_reprovision.go), and it is kept across slot restarts (initializeBootWorkspace).
func (s *Server) startupTokenAsWorkspaceToken(workspaceID, reader string) string {
	if s == nil || s.config == nil {
		return ""
	}
	if !s.config.MachineSlot {
		return strings.TrimSpace(s.config.CallbackToken)
	}
	s.recordMissingWorkspaceToken(workspaceID, reader)
	return ""
}

// bootWorkspaceStartupToken is the start-up CALLBACK_TOKEN when it is the boot workspace's own
// token, and "" in a machine slot, where it is the slot secret. It decides what the boot workspace
// and the session-host defaults start with; it records nothing, because a fresh slot has no token
// until SAM's create call arrives.
func bootWorkspaceStartupToken(cfg *config.Config) string {
	if cfg == nil || cfg.MachineSlot {
		return ""
	}
	return strings.TrimSpace(cfg.CallbackToken)
}

func (s *Server) recordMissingWorkspaceToken(workspaceID, reader string) {
	workspaceID = strings.TrimSpace(workspaceID)
	if _, seen := s.missingWorkspaceTokens.LoadOrStore(workspaceID+"\x00"+reader, struct{}{}); seen {
		return
	}
	slog.Warn("Workspace token missing in machine slot",
		"workspaceId", workspaceID,
		"reader", reader,
		"condition", "slot_workspace_token_missing",
		"action", "refused")
	if s.errorReporter != nil {
		s.errorReporter.ReportError(errSlotWorkspaceTokenMissing, "workspace-token", workspaceID, map[string]interface{}{
			"reader":    reader,
			"condition": "slot_workspace_token_missing",
		})
	}
}
