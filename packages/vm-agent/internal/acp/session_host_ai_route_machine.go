package acp

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/workspace/vm-agent/internal/samtools"
)

// On a person's own machine the coding agent runs as this process's user, so this process cannot keep
// the workspace credential from it. The machine service, which runs as root and keeps the chat's SAM
// tools listener, carries the chat's AI calls and Codex sign-in renewal there instead: it adds the
// workspace credential it keeps for the slot, and the agent gets only a local address and, for model
// calls, a key of its own chat that SAM accepts nowhere (internal/machine/sam_tools_ai.go).

// aiRouteMachineUnavailable: the machine service did not give this chat a route.
const aiRouteMachineUnavailable = "machine_route_unavailable"

// machineRouteAdvice tells the person what to do when the machine service gave no route.
const machineRouteAdvice = "Check that SAM's service is running on this machine, then start a new chat."

// codexRenewalUnavailableURL is where Codex sends its sign-in renewal when the machine service gave
// no route: never the workspace credential. The .invalid name never resolves, so the renewal fails
// and nothing leaves the machine; the current sign-in keeps working until it expires.
const codexRenewalUnavailableURL = "https://codex-renewal-unavailable.invalid/"

// Stored record messages for the machine route.
const (
	aiRouteRenewalUnavailableReport = "Codex started without sign-in renewal: no local route on this machine"
	aiRouteSwitchNotAppliedReport   = "SAM_AI_PROXY_LOCAL_ENABLED=false not applied: this machine's service carries the chat's AI route"
)

// aiRouteSwitchNotApplied: the operator's switch was off, and the machine route was used anyway.
const aiRouteSwitchNotApplied = "switched_off_not_applied"

// recordSwitchNotApplied logs and records an agent start that used the machine route although the
// operator's switch (SAM_AI_PROXY_LOCAL_ENABLED=false) was off. The switch restores the direct
// configuration, which on a person's own machine would hand the workspace credential to the coding
// agent's account; the machine route exists so that account never gets it. A start the route cannot
// serve fails or goes without renewal (openMachineAIRoute), never direct.
func (h *SessionHost) recordSwitchNotApplied(use aiRouteUse) {
	slog.Info(aiRouteSwitchNotAppliedReport,
		"workspace", h.config.WorkspaceID, "session", h.config.SessionID, "reason", aiRouteSwitchNotApplied, "use", int(use))
	h.reportLifecycle("info", aiRouteSwitchNotAppliedReport, map[string]interface{}{
		"sessionId": h.config.SessionID,
		"reason":    aiRouteSwitchNotApplied,
		"runtime":   "standalone",
		"outcome":   "machine_route",
	})
}

// openMachineAIRoute asks the machine service for this start's route. In SAM AI proxy mode and for an
// own key at a custom address a missing route fails the start; a Codex subscription starts without
// renewal and the chat says so. None of them falls back to the workspace credential.
func (h *SessionHost) openMachineAIRoute(ctx context.Context, use aiRouteUse, cred *agentCredential) (*agentCredential, error) {
	local, reason, err := h.requestMachineAIRoute(ctx, use, cred)
	if err == nil {
		return local, nil
	}
	if use != aiRouteCodexRenewal {
		return nil, h.refuseAIRoute(use, reason, "standalone", err)
	}
	h.reportRenewalUnavailable(err)
	unavailable := *cred
	unavailable.codexRefreshURL = codexRenewalUnavailableURL
	return &unavailable, nil
}

// requestMachineAIRoute returns the agent's own copy of its credential, pointed at the machine
// service's route, or the one condition that stopped it.
func (h *SessionHost) requestMachineAIRoute(ctx context.Context, use aiRouteUse, cred *agentCredential) (*agentCredential, string, error) {
	request := samtools.MachineRouteRequest{SessionID: h.config.SessionID, Use: samtools.MachineRouteCodexRenewal}
	if use != aiRouteCodexRenewal {
		request.Use, request.Base = samtools.MachineRouteModels, cred.inferenceConfig.BaseURL
		if use == aiRouteOwnKey {
			request.Use = samtools.MachineRouteOwnKey
		}
		if err := h.checkAIEndpoint(request.Base); err != nil {
			return nil, aiRouteEndpointNotSAM, err
		}
		if !samtools.UsableEndpoint(request.Base) {
			return nil, aiRouteEndpointNotHTTPS, errors.New("SAM's address is not an https URL")
		}
	}
	if request.SessionID == "" {
		return nil, aiRouteMachineUnavailable, errors.New("no session ID to name the chat")
	}
	grant, err := h.config.SamTools.MachineAIRoute(ctx, request)
	if err != nil {
		return nil, aiRouteMachineUnavailable, err
	}
	local := *cred
	if use == aiRouteCodexRenewal {
		local.codexRefreshURL = grant.URL
		return &local, "", nil
	}
	inference := *cred.inferenceConfig
	inference.BaseURL = grant.URL
	inference.APIKeySource = aiRouteKeySource
	local.inferenceConfig = &inference
	local.credential = grant.Key
	return &local, "", nil
}

// reportRenewalUnavailable logs and records a Codex start without renewal, and tells the chat.
func (h *SessionHost) reportRenewalUnavailable(cause error) {
	why := machineRouteWhy(cause)
	slog.Warn(aiRouteRenewalUnavailableReport,
		"workspace", h.config.WorkspaceID, "session", h.config.SessionID, "reason", aiRouteMachineUnavailable, "error", cause)
	h.reportLifecycle("warn", aiRouteRenewalUnavailableReport, map[string]interface{}{
		"sessionId": h.config.SessionID,
		"reason":    aiRouteMachineUnavailable,
		"runtime":   "standalone",
		"outcome":   "renewal_unavailable",
		"detail":    truncateString(cause.Error(), diagnosticErrorMaxBytes),
	})
	if h.config.MessageReporter == nil || h.config.SessionID == "" {
		return
	}
	content := "Codex sign-in renewal is unavailable on this machine right now: " + why + ". " +
		"Codex keeps working until its current sign-in expires. " + machineRouteAdvice
	if err := h.config.MessageReporter.Enqueue(MessageReportEntry{
		MessageID: uuid.NewString(), SessionID: h.config.SessionID, Role: "system",
		Content: content, Timestamp: time.Now().UTC().Format(time.RFC3339Nano),
	}); err != nil {
		slog.Warn("Failed to persist Codex renewal notice", "error", err)
	}
}

// machineRouteWhy says in words why the machine service gave no route.
func machineRouteWhy(cause error) string {
	var refused *samtools.MachineRouteRefusal
	if !errors.As(cause, &refused) {
		return "SAM's service on this machine did not answer"
	}
	if refused.Reason == samtools.MachineRouteChatNotOpen {
		return "this chat's connection to SAM on this machine is not open"
	}
	return "SAM's service on this machine refused to set it up"
}
