package machine

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/samtools"
)

// workspaceTokenExpired is reported (reportSamTools) when the AI route is about to present a
// workspace credential that has expired by this machine's clock, and resolved when a newer one is kept.
const workspaceTokenExpired = "workspace_token_expired"

// maxRefusalDetail bounds the error text logged with a refused hand-over.
const maxRefusalDetail = 120

// verifyWorkspaceTokenWith checks SAM's signature, issuer, audience, type, scope, expiry and
// workspace claim of a workspace callback credential with the machine's JWKS validator.
func verifyWorkspaceTokenWith(v *auth.JWTValidator) func(token, workspaceID string) error {
	return func(token, workspaceID string) error {
		_, err := v.ValidateWorkspaceCallbackToken(token, workspaceID)
		return err
	}
}

// serveWorkspaceToken takes a workspace credential the slot's agent has taken on (samtools.
// HandOverWorkspaceToken) and keeps it as the slot's copy (keepHandedOverWorkspaceToken). The caller
// presented the slot's secret. The credential comes from the slot's side, which the chat's coding
// agent shares, so it is kept only when SAM's signature on it checks out (b.verify) for this
// workspace: a chat can hand over only a credential SAM issued for its own workspace, which it
// already holds. The answer is sent after the slot's record is written.
func (b *broker) serveWorkspaceToken(w http.ResponseWriter, r *http.Request, workspaceID string) {
	// One line per refusal. detail is a failed check's error, cut short: its text can quote the
	// credential's header (a key ID the caller chose), never the credential.
	refuse := func(status int, reason, detail string) {
		if len(detail) > maxRefusalDetail {
			detail = detail[:maxRefusalDetail] + "..."
		}
		slog.Warn("machine: handed-over workspace credential not kept", "workspaceId", workspaceID, "reason", reason, "detail", detail)
		reply(w, status, map[string]string{"reason": reason})
	}
	body, ok := readBody(w, r, maxRenewalBody)
	if !ok {
		return
	}
	var handOver samtools.MachineTokenHandOver
	if json.Unmarshal(body, &handOver) != nil || strings.TrimSpace(handOver.Token) == "" {
		refuse(http.StatusBadRequest, samtools.MachineTokenBadRequest, "")
		return
	}
	token := strings.TrimSpace(handOver.Token)
	if b.verify == nil {
		refuse(http.StatusUnauthorized, samtools.MachineTokenNotSigned, "no validator")
		return
	}
	if err := b.verify(token, workspaceID); err != nil {
		// jwt.ErrTokenUnverifiable: no key to check the signature with (SAM's keys unreachable, or a
		// key ID not fetched yet; refreshes are rate-limited). The credential is not kept, and the
		// slot's agent tries again; a credential that was checked and failed is refused for good.
		// The error names the failed check and holds no credential.
		if errors.Is(err, jwt.ErrTokenUnverifiable) {
			refuse(http.StatusServiceUnavailable, samtools.MachineTokenNotCheckable, err.Error())
			return
		}
		refuse(http.StatusUnauthorized, samtools.MachineTokenNotSigned, err.Error())
		return
	}
	status, reason := b.slots.keepHandedOverWorkspaceToken(workspaceID, token)
	if status != http.StatusOK {
		refuse(status, reason, "")
		return
	}
	reply(w, http.StatusOK, map[string]string{"status": "kept"})
}

// keepHandedOverWorkspaceToken replaces the slot's copy of the workspace credential (see the comment
// at the top of sam_tools_ai.go) with a verified credential of the same workspace when it is the kept
// copy, or when renewsKeptToken holds: the same credential generation as the kept copy (cgen), or the
// run SAM last restarted the slot with (Slot.Generation), and a later expiry. A credential of any other
// generation is never kept: a restart retired it. A kept copy whose claims cannot be read is replaced.
// No claim value is logged.
func (m *slotManager) keepHandedOverWorkspaceToken(workspaceID, token string) (int, string) {
	// Answer a repeat or a refusal from a copy of the record, without writing it under the lock every
	// chat's AI call takes (aiRouteTarget). change decides again, so a record that changed meanwhile
	// is judged as it is then.
	if s := m.get(workspaceID); s != nil {
		if status, reason, replace := handOverDecision(workspaceID, s, token); !replace {
			if status == http.StatusOK {
				// A repeat of the kept copy, which the caller verified unexpired: the route's
				// credential is current, also when a restart wrote it into the record directly.
				m.workspaceTokenCurrent(workspaceID)
			}
			return status, reason
		}
	}
	status, reason, found := http.StatusOK, "", false
	previous, replaced := "", false
	err := m.change(workspaceID, func(s *Slot) {
		found = true
		var replace bool
		if status, reason, replace = handOverDecision(workspaceID, s, token); replace {
			previous, replaced = s.CallbackToken, true
			s.CallbackToken = token
		}
	})
	switch {
	case err != nil:
		// change keeps its update in memory when the write fails, and the file still holds the previous
		// copy. Put that copy back, or the pre-check above would answer the retry as a repeat with 200 and
		// the credential would never reach the record.
		if replaced {
			m.restoreUnrecordedToken(workspaceID, token, previous)
		}
		m.reportSamTools(workspaceID, "workspace_token_not_kept", "A handed-over workspace credential could not be recorded: "+err.Error())
		return http.StatusInternalServerError, samtools.MachineTokenNotKept
	case !found:
		return http.StatusNotFound, samtools.MachineTokenNoSlot
	case status == http.StatusOK:
		m.workspaceTokenCurrent(workspaceID)
	}
	return status, reason
}

// restoreUnrecordedToken puts back the copy a failed write left on disk, unless the record changed
// again since.
func (m *slotManager) restoreUnrecordedToken(workspaceID, unrecorded, previous string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if s := m.slots[workspaceID]; s != nil && s.CallbackToken == unrecorded {
		s.CallbackToken = previous
	}
}

// workspaceTokenCurrent resolves an open workspaceTokenExpired report: the slot's agent handed over
// the kept copy, verified and unexpired.
func (m *slotManager) workspaceTokenCurrent(workspaceID string) {
	m.resolveSamTools(workspaceID, workspaceTokenExpired, "The AI route has a current workspace credential again.")
}

// handOverDecision answers a verified hand-over against slot s: replace the kept copy, or the status
// and reason to answer with.
func handOverDecision(workspaceID string, s *Slot, token string) (status int, reason string, replace bool) {
	if s.CallbackToken == token {
		return http.StatusOK, "", false
	}
	if _, readable := readWorkspaceTokenClaims(s.CallbackToken); readable && !renewsKeptToken(workspaceID, s.CallbackToken, s.Generation, token) {
		if !sameRun(s.CallbackToken, s.Generation, token) {
			return http.StatusConflict, samtools.MachineTokenOtherRun, false
		}
		return http.StatusConflict, samtools.MachineTokenNotNewer, false
	}
	return http.StatusOK, "", true
}

// noteExpiredWorkspaceToken reports, once until a newer credential is kept, that the AI route is
// about to present a workspace credential that has expired by this machine's clock. The request still
// goes to SAM, which decides expiry: this clock only makes the cause visible in the machine's log.
func (m *slotManager) noteExpiredWorkspaceToken(workspaceID, token string) {
	claims, ok := readWorkspaceTokenClaims(token)
	if !ok || claims.ExpiresAt <= 0 || time.Now().Before(time.Unix(int64(claims.ExpiresAt), 0)) {
		return
	}
	m.reportSamTools(workspaceID, workspaceTokenExpired,
		"The chat's AI route is presenting an expired workspace credential; SAM will refuse it until the slot's agent hands over a newer one.")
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
	if !ok || fresh.Workspace != workspaceID || fresh.Scope == "node" || fresh.ExpiresAt <= old.ExpiresAt {
		return false
	}
	return sameRun(kept, run, renewed)
}

// sameRun: renewed carries a generation, and it is the kept token's or the recorded run's.
func sameRun(kept, run, renewed string) bool {
	old, _ := readWorkspaceTokenClaims(kept)
	fresh, ok := readWorkspaceTokenClaims(renewed)
	return ok && fresh.Generation != "" && (fresh.Generation == old.Generation || fresh.Generation == run)
}
