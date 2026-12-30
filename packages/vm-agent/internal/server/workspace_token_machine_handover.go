package server

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/workspace/vm-agent/internal/samtools"
)

// On a person's own machine the machine service keeps its own copy of each workspace credential for
// the chats' AI route (internal/machine/sam_tools_ai.go), and SAM delivers new credentials to this
// agent, not to it: renewals (replaceRenewedWorkspaceCallbackToken) and the credential every
// checkpoint, restore and create delivery carries (adoptWorkspaceCallbackTokenLocked). Every
// credential this agent takes on passes through propagateWorkspaceCallbackToken, which hands it to
// the machine service here, so the AI route presents the credential this agent presents.
//
// A hand-over that fails for a reason that can pass (the broker did not answer, the record could not
// be written) is tried again after the next successful heartbeat, about once a minute; one the machine
// service refuses for good (samtools.MachineTokenRefusal.Final) is logged and not repeated for that
// credential. Every outcome is logged on both sides, without the credential.

// machineTokenHandOver is the hand-over bookkeeping on Server.
type machineTokenHandOver struct {
	running sync.Mutex        // one pass at a time
	mu      sync.Mutex        // guards answer and client
	answer  map[string]string // workspace ID → the credential the machine service last answered for for good
	client  *http.Client
}

// handOverPassEnded is called with the server each time handOverWorkspaceTokensToMachineOnce returns.
// It is a test seam (the pass runs in its own goroutine after a heartbeat, so a test needs to know when
// it has ended) and is nil in production.
var handOverPassEnded atomic.Pointer[func(*Server)]

// handsTokensToMachine: this agent is a slot of a machine service that carries the chats' AI route
// (config.EnvSlotAIRoute). Rented VMs and Instant keep no second copy, so nothing is handed over there.
func (s *Server) handsTokensToMachine() bool {
	return s.config != nil && s.config.IsStandaloneMode() && s.config.SlotAIRoute &&
		strings.TrimSpace(s.config.NodeControlPlaneURL) != "" && strings.TrimSpace(s.config.CallbackToken) != ""
}

// handOverWorkspaceTokensToMachineOnce hands every workspace credential the machine service has not
// answered for to it, unless a pass is already running. A credential taken on during the pass is
// handed over in the same pass; one taken on while another pass holds the lock, or after this pass
// found nothing left but before it released the lock, waits for the next heartbeat's pass.
func (s *Server) handOverWorkspaceTokensToMachineOnce() {
	defer func() {
		if ended := handOverPassEnded.Load(); ended != nil {
			(*ended)(s)
		}
	}()
	if !s.handsTokensToMachine() || !s.machineToken.running.TryLock() {
		return
	}
	defer s.machineToken.running.Unlock()
	tried := make(map[string]string)
	for {
		pending := s.workspaceTokensForMachine(tried)
		if len(pending) == 0 {
			return
		}
		for workspaceID, token := range pending {
			tried[workspaceID] = token
			s.handOverWorkspaceTokenToMachine(workspaceID, token)
		}
	}
}

// workspaceTokensForMachine lists the workspaces whose current credential the machine service has not
// answered for and this pass has not tried, and forgets workspaces that are gone.
func (s *Server) workspaceTokensForMachine(tried map[string]string) map[string]string {
	s.workspaceMu.RLock()
	current := make(map[string]string, len(s.workspaces))
	slotSecret := strings.TrimSpace(s.config.CallbackToken)
	for id, runtime := range s.workspaces {
		// Before SAM's create delivery a runtime can hold the slot's own secret (config.CallbackToken)
		// as its token; that is not a workspace credential and is never handed over.
		if token := strings.TrimSpace(runtime.CallbackToken); token != "" && token != slotSecret {
			current[id] = token
		}
	}
	s.workspaceMu.RUnlock()

	s.machineToken.mu.Lock()
	defer s.machineToken.mu.Unlock()
	for id := range s.machineToken.answer {
		if _, ok := current[id]; !ok {
			delete(s.machineToken.answer, id)
		}
	}
	pending := make(map[string]string)
	for id, token := range current {
		if s.machineToken.answer[id] != token && tried[id] != token {
			pending[id] = token
		}
	}
	return pending
}

func (s *Server) handOverWorkspaceTokenToMachine(workspaceID, token string) {
	ctx, cancel := context.WithTimeout(context.Background(), s.config.SlotAIRouteTimeout)
	defer cancel()
	err := samtools.HandOverWorkspaceToken(ctx, s.machineTokenClient(), s.config.NodeControlPlaneURL, s.config.CallbackToken, token)
	var refused *samtools.MachineTokenRefusal
	switch {
	case err == nil:
		slog.Info("Workspace credential handed to the machine service", "workspace", workspaceID)
	case errors.As(err, &refused) && refused.Final():
		slog.Warn("Machine service refused the workspace credential; not handing it over again",
			"workspace", workspaceID, "status", refused.Status, "reason", refused.Reason)
	default:
		slog.Warn("Workspace credential not handed to the machine service; will try again after the next heartbeat",
			"workspace", workspaceID, "error", err)
		return
	}
	s.machineToken.mu.Lock()
	defer s.machineToken.mu.Unlock()
	if s.machineToken.answer == nil {
		s.machineToken.answer = make(map[string]string)
	}
	s.machineToken.answer[workspaceID] = token
}

// machineTokenClient talks to the broker on loopback; no proxy from the environment may stand in between.
func (s *Server) machineTokenClient() *http.Client {
	s.machineToken.mu.Lock()
	defer s.machineToken.mu.Unlock()
	if s.machineToken.client == nil {
		s.machineToken.client = &http.Client{Timeout: s.config.SlotAIRouteTimeout, Transport: &http.Transport{Proxy: nil}}
	}
	return s.machineToken.client
}
