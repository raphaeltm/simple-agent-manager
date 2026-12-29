package machine

import (
	"encoding/base64"
	"encoding/json"
	"strings"
)

// keepRenewedWorkspaceToken replaces the slot's copy of the workspace credential with a renewal's
// answer (see the comment at the top of sam_tools_ai.go). The answer is kept when either:
//
//   - the renewal presented the copy kept here, or
//   - the answer belongs to the same credential generation as the kept copy (cgen), or to the run SAM
//     last restarted the slot with (Slot.Generation), and expires later than the kept copy.
//
// The second case keeps the copy current when the slot's agent holds a token this service never
// saw: a record written before the service kept renewals holds the token the slot was created with,
// and a renewal answer can reach this service but not the agent, which then renews the token it
// still has. The recorded run covers a slot restarted before this service kept restart tokens: its
// record holds the run's generation but still the creation token. A token of any other generation is
// never kept: a restart retired it, and generations are not compared for order here. The claims are read without checking the signature, since SAM verified the
// token it answered with; no claim value is logged.
func (m *slotManager) keepRenewedWorkspaceToken(workspaceID, presented string, answer []byte) {
	var renewed struct {
		Renewed bool   `json:"renewed"`
		Token   string `json:"token"`
	}
	if json.Unmarshal(answer, &renewed) != nil || !renewed.Renewed || renewed.Token == "" {
		return
	}
	if err := m.change(workspaceID, func(s *Slot) {
		if secretMatches(s.CallbackToken, presented) || renewsKeptToken(workspaceID, s.CallbackToken, s.Generation, renewed.Token) {
			s.CallbackToken = renewed.Token
		}
	}); err != nil {
		m.reportSamTools(workspaceID, "workspace_token_not_kept", "A renewed workspace credential could not be recorded: "+err.Error())
	}
}

// workspaceTokenClaims are the claims read from a workspace credential. Nothing here authenticates
// anyone with them.
type workspaceTokenClaims struct {
	Workspace  string  `json:"workspace"`
	Scope      string  `json:"scope"`
	ExpiresAt  float64 `json:"exp"`
	Generation string  `json:"cgen"`
}

func readWorkspaceTokenClaims(token string) (workspaceTokenClaims, bool) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return workspaceTokenClaims{}, false
	}
	payload, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	if err != nil {
		return workspaceTokenClaims{}, false
	}
	var claims workspaceTokenClaims
	if json.Unmarshal(payload, &claims) != nil {
		return workspaceTokenClaims{}, false
	}
	return claims, true
}

// renewsKeptToken: renewed is this workspace's token, of the kept token's generation or of the run
// recorded for the slot (run), and expires after the kept token. A renewed token without a generation,
// or a kept one whose claims cannot be read, renews nothing.
func renewsKeptToken(workspaceID, kept, run, renewed string) bool {
	old, ok := readWorkspaceTokenClaims(kept)
	if !ok {
		return false
	}
	fresh, ok := readWorkspaceTokenClaims(renewed)
	if !ok || fresh.Generation == "" || fresh.Workspace != workspaceID || fresh.Scope == "node" || fresh.ExpiresAt <= old.ExpiresAt {
		return false
	}
	return fresh.Generation == old.Generation || fresh.Generation == run
}
