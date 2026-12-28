package server

// The renewal pass's bookkeeping per session (see workspace_mcp_token_renewal.go for the pass).

// samMcpTokenRenewalState is the bookkeeping for the candidate's installed token, and the delivery it
// was read under (setSamMcpTokenRenewalState).
func (s *Server) samMcpTokenRenewalState(candidate samMcpTokenRenewalCandidate) (samMcpTokenRenewalState, uint64) {
	s.mcpTokenRenewal.mu.Lock()
	defer s.mcpTokenRenewal.mu.Unlock()
	delivery := s.mcpTokenRenewal.deliveries[candidate.key()]
	state := s.mcpTokenRenewal.state[candidate.key()]
	if state.token != candidate.token() {
		return samMcpTokenRenewalState{token: candidate.token()}, delivery
	}
	return state, delivery
}

// setSamMcpTokenRenewalState stores a pass's bookkeeping, unless a delivery registered since the pass
// read it: that delivery started the session's renewal over.
func (s *Server) setSamMcpTokenRenewalState(key string, delivery uint64, state samMcpTokenRenewalState) {
	s.mcpTokenRenewal.mu.Lock()
	defer s.mcpTokenRenewal.mu.Unlock()
	if s.mcpTokenRenewal.deliveries[key] != delivery {
		return
	}
	if s.mcpTokenRenewal.state == nil {
		s.mcpTokenRenewal.state = make(map[string]samMcpTokenRenewalState)
	}
	s.mcpTokenRenewal.state[key] = state
}

// startSamMcpTokenRenewalOver forgets a session's renewal bookkeeping when SAM delivers its MCP
// servers (a chat created or started). The bookkeeping is keyed on the token this agent holds, which
// does not change when the trusted side keeps the token and this agent holds a stand-in for it
// (acp.SamMcpEntryIsLocal): a refusal or an unavailable answer for the previous token would otherwise
// stop the newly delivered one from ever being renewed.
func (s *Server) startSamMcpTokenRenewalOver(workspaceID, sessionID string) {
	key := workspaceID + ":" + sessionID
	s.mcpTokenRenewal.mu.Lock()
	defer s.mcpTokenRenewal.mu.Unlock()
	if s.mcpTokenRenewal.deliveries == nil {
		s.mcpTokenRenewal.deliveries = make(map[string]uint64)
	}
	s.mcpTokenRenewal.deliveries[key]++
	delete(s.mcpTokenRenewal.state, key)
}

// forgetStaleSamMcpTokenRenewals drops state for sessions that are gone.
func (s *Server) forgetStaleSamMcpTokenRenewals(candidates []samMcpTokenRenewalCandidate) {
	live := make(map[string]bool, len(candidates))
	for _, candidate := range candidates {
		live[candidate.key()] = true
	}
	s.mcpTokenRenewal.mu.Lock()
	defer s.mcpTokenRenewal.mu.Unlock()
	for key := range s.mcpTokenRenewal.state {
		if !live[key] {
			delete(s.mcpTokenRenewal.state, key)
		}
	}
	for key := range s.mcpTokenRenewal.deliveries {
		if !live[key] {
			delete(s.mcpTokenRenewal.deliveries, key)
		}
	}
}
