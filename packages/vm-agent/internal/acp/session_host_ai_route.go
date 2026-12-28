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
// Only SAM AI proxy mode is covered. A person's own API key or subscription is not SAM's credential
// and keeps its configuration.

// aiRouteKeySource marks a credential this process pointed at the local AI route. It never comes
// from the control plane.
const aiRouteKeySource = "local-ai-route"

// aiRoute is one agent start's route through the listener.
type aiRoute struct {
	upstreamBase string          // the AI proxy base SAM returned with the agent key
	proxy        *samtools.Proxy // the listener whose address the agent is configured with
}

// Reasons an agent start in SAM AI proxy mode does not use the local route, besides the listener's
// own (samToolsFallback*). Each names one condition, so stored records can be counted (rule 74).
const (
	aiRouteSwitchedOff          = "switched_off"
	aiRouteRuntimeNotCovered    = "runtime_not_covered"
	aiRouteEndpointNotHTTPS     = "ai_endpoint_not_https"
	aiRouteEndpointNotSAM       = "ai_endpoint_not_control_plane"
	aiRouteCallbackTokenMissing = "workspace_credential_missing"
)

// Messages of the stored records, one per outcome.
const (
	aiRouteRefusedReport = "Agent not started: no local route to SAM's AI proxy"
	aiRouteDirectReport  = "Agent started with the workspace credential as its AI key"
)

// prepareAIRoute decides, for one agent start, how an agent in SAM AI proxy mode reaches the proxy.
// It returns the credential the agent process gets: cred itself in every other mode, or a copy with
// a local address and the stand-in. If the route cannot be opened the start fails: every condition
// is either one code inside the container can cause, or one its devcontainer or the installation
// must fix, and an agent without an AI key could not answer anyway.
//
// Two cases still hand the workspace credential over, and each such start is recorded with its reason:
//   - the operator turned the route off (SAM_AI_PROXY_LOCAL_ENABLED=false). The switch is temporary;
//     removing it is tracked by tasks/backlog/2026-12-28-remove-ai-proxy-local-switch.md (rule 42).
//   - no devcontainer and no network of its own: Instant chats and people's own Macs, where other
//     chats or slots share this process's loopback. Those are later slices
//     (idea 01MAXAHEFM7GTP8V7VBYKQZ26A).
//
// A Linux slot on a person's own machine has a network namespace of its own
// (SamToolsConfig.OwnNetwork), so the listener opens on this process's loopback and the coding agent
// gets the local address as on a rented VM. What that boundary rests on: the coding agent runs as
// this process's user and is its child. What a SAM AI proxy chat is itself configured with (its
// environment, arguments and configuration) no longer holds the credential; chats in other provider
// modes are configured as before. This process still holds it in memory. Reading another
// process's memory or environment as the same user needs that process to be dumpable or the reader
// to hold CAP_SYS_PTRACE; the slot agent and slot-init are made non-dumpable (childenv.HardenProcess)
// and the slot container drops every capability with no-new-privileges. If hardening fails it is
// logged, and the boundary is the one an own machine had before
// (tasks/backlog/2026-12-27-agent-hardening-failure-not-reported.md).
//
// It closes any earlier route first. Stopping an agent does that too, but two overlapping selections
// can start one agent over another without a stop between them.
func (h *SessionHost) prepareAIRoute(ctx context.Context, containerID, agentType string, cred *agentCredential) (*agentCredential, error) {
	h.samTools.ai.Store(nil)
	if !usesSamAIProxy(agentType, cred) {
		return cred, nil
	}
	runtime := "devcontainer"
	if containerID == "" {
		runtime = "standalone"
		if !h.config.SamTools.OwnNetwork {
			h.recordDirectAIKey("info", aiRouteRuntimeNotCovered, runtime)
			return cred, nil
		}
	}
	if !h.config.SamTools.AIRoute {
		h.recordDirectAIKey("warn", aiRouteSwitchedOff, runtime)
		return cred, nil
	}
	base := cred.inferenceConfig.BaseURL
	if err := h.checkAIEndpoint(base); err != nil {
		return nil, h.refuseAIRoute(aiRouteEndpointNotSAM, runtime, err)
	}
	if h.callbackToken() == "" {
		return nil, h.refuseAIRoute(aiRouteCallbackTokenMissing, runtime, errors.New("no workspace callback token"))
	}
	proxy, reason, err := h.openLocalListener(ctx, containerID)
	if err != nil {
		return nil, h.refuseAIRoute(reason, runtime, err)
	}
	localBase, err := proxy.AIBaseURL(base)
	if err != nil {
		return nil, h.refuseAIRoute(aiRouteEndpointNotHTTPS, runtime, err)
	}
	h.samTools.ai.Store(&aiRoute{upstreamBase: base, proxy: proxy})

	local := *cred
	inference := *cred.inferenceConfig
	inference.BaseURL = localBase
	inference.APIKeySource = aiRouteKeySource
	local.inferenceConfig = &inference
	local.credential = samtools.AIStandInKey
	return &local, nil
}

// usesSamAIProxy reports SAM AI proxy mode: SAM pays for the model and the workspace credential is
// the key. The same key source also serves a person's own key with a custom address (the
// *-passthrough providers), which this route does not handle.
func usesSamAIProxy(agentType string, cred *agentCredential) bool {
	if cred == nil || cred.inferenceConfig == nil || cred.inferenceConfig.APIKeySource != "callback-token" {
		return false
	}
	provider := cred.inferenceConfig.Provider
	if _, supported := proxyEnvDescriptorFor(agentType, provider); !supported {
		return false // injectProxyCredential refuses the start
	}
	return provider == "anthropic-proxy" || provider == "openai-proxy"
}

// checkAIEndpoint refuses an AI proxy address on another host than SAM's API: the workspace
// credential must not travel there. That the address is https is the listener's own check
// (samtools.Proxy.AIBaseURL).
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
	if route == nil {
		return "", "", false
	}
	return route.upstreamBase, h.callbackToken(), true
}

func (h *SessionHost) recordDirectAIKey(level, reason, runtime string) {
	slog.Warn("Agent gets the workspace credential as its AI key",
		"workspace", h.config.WorkspaceID, "session", h.config.SessionID, "reason", reason, "runtime", runtime)
	h.reportLifecycle(level, aiRouteDirectReport, map[string]interface{}{
		"sessionId": h.config.SessionID,
		"reason":    reason,
		"runtime":   runtime,
		"outcome":   "direct",
	})
}

// refuseAIRoute records the refusal, closes the listener (no agent will use it) and returns the error
// the chat shows.
func (h *SessionHost) refuseAIRoute(reason, runtime string, cause error) error {
	h.samTools.ai.Store(nil)
	h.samTools.dropListener()
	slog.Error("Agent start refused: no local route to SAM's AI proxy",
		"workspace", h.config.WorkspaceID, "session", h.config.SessionID, "reason", reason, "error", cause)
	h.reportLifecycle("warn", aiRouteRefusedReport, map[string]interface{}{
		"sessionId": h.config.SessionID,
		"reason":    reason,
		"runtime":   runtime,
		"outcome":   "refused",
		"detail":    truncateString(cause.Error(), diagnosticErrorMaxBytes),
	})
	return fmt.Errorf("%s (%s)", aiRouteRefusalMessage(reason), reason)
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
	case samToolsFallbackNotConfigured, aiRouteCallbackTokenMissing:
		return "This machine cannot connect the agent to SAM's AI proxy safely. Start a new chat on a new machine." + otherwise
	default: // the container stopped, restarted or blocked the listener while the agent was starting
		return "SAM could not open the agent's local connection to SAM's AI proxy because its container or machine changed or blocked it while the agent was starting. " +
			"Try again; if it keeps failing, start a new chat." + otherwise
	}
}
