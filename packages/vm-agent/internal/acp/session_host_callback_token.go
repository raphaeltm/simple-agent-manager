package acp

import (
	"errors"
	"strings"
)

// callbackToken returns the workspace callback token for control-plane calls:
// the latest one delivered through SetCallbackToken, else the token the host was
// created with. Every control-plane request and every agent process start reads
// it here, so a renewal reaches activity, usage, interaction, agent-key and
// runtime-asset calls, and the credentials injected into the next agent start.
//
// Lock-free: callers include the ACP notification goroutine, which must never
// block on h.mu (see the mirror fields on SessionHost and .claude/rules/46).
func (h *SessionHost) callbackToken() string {
	if token, ok := h.renewedCallbackToken.Load().(string); ok && token != "" {
		return token
	}
	return h.config.CallbackToken
}

// workspaceTokenMissingStep names the refusal in boot logs and machine errors.
const workspaceTokenMissingStep = "workspace_token"

// errWorkspaceTokenMissing is the reason a slot's agent does not start: the chat sees it, and the
// machine error SAM stores carries it with the step above. It names the condition and how to leave
// it, never a token.
var errWorkspaceTokenMissing = errors.New("This chat has no SAM workspace token on this machine, so its agent cannot start. Restart or rebuild the workspace to get a new one.")

// requireWorkspaceToken refuses an agent start in a host that must have a workspace token of its
// own (GatewayConfig.RequireWorkspaceToken) and has none.
func (h *SessionHost) requireWorkspaceToken() error {
	if h.config.RequireWorkspaceToken && strings.TrimSpace(h.callbackToken()) == "" {
		return errWorkspaceTokenMissing
	}
	return nil
}

// SetCallbackToken replaces the workspace callback token used by this host's
// later control-plane calls. Empty tokens are ignored. An agent process that is
// already running keeps the credentials it was started with (for example the
// platform AI proxy key); it picks up the new token on its next (re)start, which
// a workspace credential rotation forces through
// RestartAgentProcessForCredentialRotation.
func (h *SessionHost) SetCallbackToken(token string) {
	if token = strings.TrimSpace(token); token != "" {
		h.renewedCallbackToken.Store(token)
	}
}

// UsesCallbackToken reports whether this host's control-plane calls currently
// authenticate with token, without exposing the token itself. Used by the
// server package to verify that renewals reach every live host.
func (h *SessionHost) UsesCallbackToken(token string) bool {
	return token != "" && h.callbackToken() == token
}
