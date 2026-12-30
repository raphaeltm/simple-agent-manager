package acp

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	neturl "net/url"
	"strings"

	"github.com/workspace/vm-agent/internal/samtools"
)

// SAM's AI proxy authenticates a workspace by its callback token. An agent started in a devcontainer
// does not get that token: its AI base address is the chat's local listener (internal/samtools), its
// key is a fixed stand-in SAM accepts nowhere, and the listener adds the token, read for every
// request, so a renewal needs no agent restart.
//
// Two of a person's own sign-ins need the workspace credential as well, and use the same listener: an
// own key at a custom address, which SAM adds on its side (the *-passthrough providers), and a Codex
// subscription, whose renewals SAM serializes. Every other own key or subscription keeps its
// configuration: nothing in it is SAM's.

// aiRouteKeySource marks a credential this process pointed at the local AI route. It never comes
// from the control plane.
const aiRouteKeySource = "local-ai-route"

// aiRoute is one agent start's route through the listener.
type aiRoute struct {
	upstreamBase string          // the AI proxy base SAM returned with the agent key, "" for a renewal route
	refresh      string          // SAM's Codex renewal address, "" for a model route
	proxy        *samtools.Proxy // the listener whose address the agent is configured with
}

// aiRouteUse is why an agent start needs the workspace credential, or aiRouteUnused.
type aiRouteUse int

const (
	aiRouteUnused       aiRouteUse = iota
	aiRouteSamModels               // SAM AI proxy mode: SAM pays for the model
	aiRouteOwnKey                  // a person's own key at a custom address
	aiRouteCodexRenewal            // a person's Codex subscription
)

// Reasons an agent start that needs the local route does not use it, besides the listener's own
// (samToolsFallback*). Each names one condition, so stored records can be counted (rule 74).
const (
	aiRouteSwitchedOff          = "switched_off"
	aiRouteRuntimeNotCovered    = "runtime_not_covered"
	aiRouteEndpointNotHTTPS     = "ai_endpoint_not_https"
	aiRouteEndpointNotSAM       = "ai_endpoint_not_control_plane"
	aiRouteCallbackTokenMissing = "workspace_credential_missing"
)

// Messages of the stored records, one per outcome.
const (
	aiRouteRefusedReport      = "Agent not started: no local route to SAM's AI proxy"
	aiRouteOwnKeyRefuseReport = "Agent not started: no local route to its custom AI address"
	aiRouteDirectReport       = "Agent started with the workspace credential as its AI key"
	aiRouteDirectRenewReport  = "Codex started with the workspace credential in its sign-in renewal address"
	aiRouteDirectOwnKeyReport = "Agent started with the workspace credential in its custom AI address"
)

func (u aiRouteUse) directReport() string {
	switch u {
	case aiRouteCodexRenewal:
		return aiRouteDirectRenewReport
	case aiRouteOwnKey:
		return aiRouteDirectOwnKeyReport
	default:
		return aiRouteDirectReport
	}
}

// prepareAIRoute decides, for one agent start, how an agent whose AI access needs the workspace
// credential gets it. It returns the credential the agent process gets: cred itself in every other
// mode, or a copy with a local address and, for model calls, the stand-in.
//
// In SAM AI proxy mode a route that cannot be opened fails the start: every condition is either one
// code inside the container can cause, or one its devcontainer or the installation must fix, and an
// agent without an AI key could not answer anyway.
//
// These cases still hand the workspace credential over, and each such start is recorded with its
// reason:
//   - the operator turned the route off (SAM_AI_PROXY_LOCAL_ENABLED=false) for a devcontainer. The
//     switch is temporary; removing it is tracked by tasks/backlog/2026-12-28-remove-ai-proxy-local-switch.md
//     (rule 42). Where the machine service offers its route the switch is not applied.
//   - a person's own key or Codex subscription whose route could not be opened (startsDirect).
//   - no devcontainer and no machine service route: Instant chats, and own machines whose service
//     does not offer the route, where the coding agent runs as this process's user and a trusted side
//     outside this process has to hold the credential (idea 01MAXAHEFM7GTP8V7VBYKQZ26A). Where the
//     machine service offers it, openMachineAIRoute asks it instead.
//
// It closes any earlier route first. Stopping an agent does that too, but two overlapping selections
// can start one agent over another without a stop between them.
func (h *SessionHost) prepareAIRoute(ctx context.Context, containerID, agentType string, cred *agentCredential) (*agentCredential, error) {
	h.samTools.ai.Store(nil)
	use := h.aiRouteUseOf(agentType, cred)
	if use == aiRouteUnused {
		return cred, nil
	}
	runtime := "devcontainer"
	if containerID == "" {
		runtime = "standalone"
		if h.config.SamTools.MachineAIRoute == nil {
			h.recordDirectAIKey("info", use, aiRouteRuntimeNotCovered, runtime, nil)
			return cred, nil
		}
	}
	if containerID == "" {
		// The machine route ignores the operator's switch (recordSwitchNotApplied says why).
		if !h.config.SamTools.AIRoute {
			h.recordSwitchNotApplied(use)
		}
		return h.openMachineAIRoute(ctx, use, cred)
	}
	if !h.config.SamTools.AIRoute {
		h.recordDirectAIKey("warn", use, aiRouteSwitchedOff, runtime, nil)
		return cred, nil
	}
	local, reason, err := h.openAIRoute(ctx, containerID, use, cred)
	switch {
	case err == nil:
		return local, nil
	case !startsDirect(use, reason):
		return nil, h.refuseAIRoute(use, reason, "devcontainer", err)
	default: // temporary: tasks/backlog/2026-12-28-sam-tools-proxy-fail-closed.md (rule 42)
		h.recordDirectAIKey("warn", use, reason, "devcontainer", err)
		return cred, nil
	}
}

// startsDirect reports whether a start whose route could not be opened goes ahead as before the route.
// SAM AI proxy mode never does. A person's own sign-in does, until production shows how often a
// listener cannot be opened; refusing those starts too is tracked by
// tasks/backlog/2026-12-28-sam-tools-proxy-fail-closed.md (rule 42). Two reasons are not about the
// listener and refuse already: an address on another host, where the workspace credential must not go,
// and no workspace credential, without which SAM answers no call.
func startsDirect(use aiRouteUse, reason string) bool {
	return use != aiRouteSamModels && reason != aiRouteEndpointNotSAM && reason != aiRouteCallbackTokenMissing
}

// openAIRoute opens the listener for one use and returns the agent's own copy of its credential, or
// the one condition that stopped it.
func (h *SessionHost) openAIRoute(ctx context.Context, containerID string, use aiRouteUse, cred *agentCredential) (*agentCredential, string, error) {
	upstream := h.codexRefreshEndpoint()
	if use != aiRouteCodexRenewal {
		upstream = cred.inferenceConfig.BaseURL
		if err := h.checkAIEndpoint(upstream); err != nil {
			return nil, aiRouteEndpointNotSAM, err
		}
	}
	if h.callbackToken() == "" {
		return nil, aiRouteCallbackTokenMissing, errors.New("no workspace callback token")
	}
	if !samtools.UsableEndpoint(upstream) {
		return nil, aiRouteEndpointNotHTTPS, errors.New("SAM's address is not an https URL")
	}
	proxy, reason, err := h.openLocalListener(ctx, containerID)
	if err != nil {
		return nil, reason, err
	}
	local := *cred
	if use == aiRouteCodexRenewal {
		h.samTools.ai.Store(&aiRoute{refresh: upstream, proxy: proxy})
		local.codexRefreshURL = proxy.CodexRefreshURL()
		return &local, "", nil
	}
	localBase, err := proxy.AIBaseURL(upstream)
	if err != nil {
		return nil, aiRouteEndpointNotHTTPS, err
	}
	h.samTools.ai.Store(&aiRoute{upstreamBase: upstream, proxy: proxy})
	inference := *cred.inferenceConfig
	inference.BaseURL = localBase
	inference.APIKeySource = aiRouteKeySource
	local.inferenceConfig = &inference
	local.credential = samtools.AIStandInKey
	if use == aiRouteOwnKey {
		local.credential = samtools.OwnKeyStandInKey
	}
	return &local, "", nil
}

// aiRouteUseOf reports why this start would be given the workspace credential for its AI access.
func (h *SessionHost) aiRouteUseOf(agentType string, cred *agentCredential) aiRouteUse {
	if cred == nil {
		return aiRouteUnused
	}
	if _, renews := h.codexRefreshProxyEnv(agentType, cred); renews {
		return aiRouteCodexRenewal
	}
	if cred.inferenceConfig == nil || cred.inferenceConfig.APIKeySource != "callback-token" {
		return aiRouteUnused
	}
	provider := cred.inferenceConfig.Provider
	if _, supported := proxyEnvDescriptorFor(agentType, provider); !supported {
		return aiRouteUnused // injectProxyCredential refuses the start
	}
	if strings.HasSuffix(provider, "-passthrough") {
		return aiRouteOwnKey
	}
	return aiRouteSamModels
}

// checkAIEndpoint refuses an AI proxy address on another host than SAM's API: the workspace
// credential must not travel there. That the address is https is samtools.UsableEndpoint's check.
func (h *SessionHost) checkAIEndpoint(base string) error {
	endpoint, err := neturl.Parse(base)
	if err != nil {
		return err
	}
	controlPlane, err := neturl.Parse(h.config.ControlPlaneURL)
	if err != nil {
		return err
	}
	if !strings.EqualFold(endpoint.Host, controlPlane.Host) {
		return errors.New("the AI proxy address is not on this installation's control plane")
	}
	return nil
}

// aiUpstream is the AI proxy base and the workspace credential as they are now.
func (h *SessionHost) aiUpstream() (string, string, bool) {
	route := h.samTools.ai.Load()
	if route == nil || route.upstreamBase == "" {
		return "", "", false
	}
	return route.upstreamBase, h.callbackToken(), true
}

// codexRefreshUpstream is SAM's Codex renewal address and the workspace credential as they are now.
func (h *SessionHost) codexRefreshUpstream() (string, string, bool) {
	route := h.samTools.ai.Load()
	if route == nil || route.refresh == "" {
		return "", "", false
	}
	return route.refresh, h.callbackToken(), true
}

// recordDirectAIKey stores that a start got the workspace credential, and why. cause is nil when no
// failure led to it.
func (h *SessionHost) recordDirectAIKey(level string, use aiRouteUse, reason, runtime string, cause error) {
	record := map[string]interface{}{
		"sessionId": h.config.SessionID,
		"reason":    reason,
		"runtime":   runtime,
		"outcome":   "direct",
	}
	if cause != nil {
		record["detail"] = truncateString(cause.Error(), diagnosticErrorMaxBytes)
	}
	slog.Warn(use.directReport(),
		"workspace", h.config.WorkspaceID, "session", h.config.SessionID, "reason", reason, "runtime", runtime, "error", cause)
	h.reportLifecycle(level, use.directReport(), record)
}

// refuseAIRoute records the refusal, closes the listener (no agent will use it) and returns the error
// the chat shows.
func (h *SessionHost) refuseAIRoute(use aiRouteUse, reason, runtime string, cause error) error {
	report, message := aiRouteRefusedReport, aiRouteRefusalMessage(reason)
	if use == aiRouteOwnKey {
		report, message = aiRouteOwnKeyRefuseReport, ownKeyRefusalMessage(reason)
	}
	h.samTools.ai.Store(nil)
	h.samTools.dropListener()
	slog.Error(report,
		"workspace", h.config.WorkspaceID, "session", h.config.SessionID, "reason", reason, "error", cause)
	h.reportLifecycle("warn", report, map[string]interface{}{
		"sessionId": h.config.SessionID,
		"reason":    reason,
		"runtime":   runtime,
		"outcome":   "refused",
		"detail":    truncateString(cause.Error(), diagnosticErrorMaxBytes),
	})
	return fmt.Errorf("%s (%s)", message, reason)
}

// ownKeyRefusalMessage is aiRouteRefusalMessage for a person's own key at a custom address, which is
// refused for two reasons only (startsDirect).
func ownKeyRefusalMessage(reason string) string {
	if reason == aiRouteEndpointNotSAM {
		return "SAM did not start the agent, because the address it would use for your custom AI endpoint is not on this installation's own API domain. " +
			"Ask the person who runs this installation to check its base domain."
	}
	if reason == aiRouteMachineUnavailable {
		return "SAM did not start the agent, because the SAM service on this machine could not connect it to your custom AI endpoint. " + machineRouteAdvice
	}
	return "This machine cannot connect the agent to your custom AI endpoint. Start a new chat on a new machine."
}

// aiRouteRefusalMessage tells the person what stopped the start and what to change.
func aiRouteRefusalMessage(reason string) string {
	const otherwise = " Or choose your own API key or subscription for this agent in Settings."
	switch reason {
	case samToolsFallbackHostNetwork:
		return "SAM's AI proxy needs the devcontainer to have its own network, but this repository's devcontainer uses the machine's network. " +
			"Remove \"--network=host\" (or \"--net=host\") from runArgs in devcontainer.json, or \"network_mode: host\" from its compose file, then start a new chat." + otherwise
	case aiRouteEndpointNotHTTPS, aiRouteEndpointNotSAM:
		return "SAM's AI proxy address is not usable on this installation: it must be an https address on SAM's own API domain. " +
			"Ask the person who runs this installation to check its base domain." + otherwise
	case aiRouteMachineUnavailable:
		return "SAM did not start the agent, because the SAM service on this machine could not connect it to SAM's AI proxy. " + machineRouteAdvice + otherwise
	case samToolsFallbackNotConfigured, aiRouteCallbackTokenMissing:
		return "This machine cannot connect the agent to SAM's AI proxy safely. Start a new chat on a new machine." + otherwise
	default: // the container stopped, restarted or blocked the listener while the agent was starting
		return "SAM could not open the devcontainer's connection to SAM's AI proxy because the container changed or blocked it while the agent was starting. " +
			"Try again; if it keeps failing, start a new chat." + otherwise
	}
}
