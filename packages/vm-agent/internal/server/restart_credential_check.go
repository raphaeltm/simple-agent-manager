package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"time"
)

// restartPreconditionMaxBodyBytes bounds the restart request body: two small fields.
const restartPreconditionMaxBodyBytes = 4 * 1024

// restartPreconditionMaxMinValidSeconds bounds the requested margin so it cannot overflow a
// time.Duration. A callback credential lasts 24 hours, so a week refuses nothing real.
const restartPreconditionMaxMinValidSeconds = 7 * 24 * 60 * 60

// Reasons a restart is refused because the saved credential would not keep the server reporting.
// The control plane maps each to a plain next step (apps/api/src/services/operations-actions/restart-vm-agent.ts); keep the
// two lists in step.
const (
	restartRefusedSavedCredentialUnavailable  = "saved_credential_unavailable"
	restartRefusedSavedCredentialInvalid      = "saved_credential_invalid"
	restartRefusedSavedCredentialGeneration   = "saved_credential_generation_mismatch"
	restartRefusedSavedCredentialExpiringSoon = "saved_credential_expiring"
)

// restartPrecondition is the body of POST /admin/restart-agent. Every field is required: the
// control plane sends the generation it holds for this node (null for VM nodes, whose credentials
// carry no generation), and how long the saved credential must stay valid after the restart.
type restartPrecondition struct {
	minValid   time.Duration
	generation string
}

func parseRestartPrecondition(r *http.Request) (restartPrecondition, error) {
	var body struct {
		SavedCallbackCredential *struct {
			MinValidSeconds    int64           `json:"minValidSeconds"`
			CallbackGeneration json.RawMessage `json:"callbackGeneration"`
		} `json:"savedCallbackCredential"`
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, restartPreconditionMaxBodyBytes+1))
	if err != nil || len(data) > restartPreconditionMaxBodyBytes {
		return restartPrecondition{}, fmt.Errorf("restart request body is unreadable or too large")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&body); err != nil {
		return restartPrecondition{}, fmt.Errorf("restart request needs one savedCallbackCredential precondition")
	}
	if _, err := decoder.Token(); err != io.EOF {
		return restartPrecondition{}, fmt.Errorf("restart request needs one savedCallbackCredential precondition")
	}
	saved := body.SavedCallbackCredential
	if saved == nil || saved.MinValidSeconds <= 0 || saved.MinValidSeconds > restartPreconditionMaxMinValidSeconds ||
		len(saved.CallbackGeneration) == 0 {
		return restartPrecondition{}, fmt.Errorf("restart request needs minValidSeconds and callbackGeneration")
	}
	// An absent generation and null differ: absent is a malformed request, null is "this node's
	// credentials carry no generation" (VM nodes, nodes.callback_generation IS NULL).
	var generation *string
	if err := json.Unmarshal(saved.CallbackGeneration, &generation); err != nil || (generation != nil && *generation == "") {
		return restartPrecondition{}, fmt.Errorf("callbackGeneration must be null or a non-empty string")
	}
	precondition := restartPrecondition{minValid: time.Duration(saved.MinValidSeconds) * time.Second}
	if generation != nil {
		precondition.generation = *generation
	}
	return precondition, nil
}

// savedCredentialRefusal answers whether a saved credential is one the control plane accepts
// (verifyCallbackToken: signature, type, scope, this node, not expired, and the control plane's
// current generation) for at least the requested time from now. It runs without nodeCallbackMu:
// validating a credential signed with a key this agent has not cached fetches the JWKS, and that
// lock is never held over HTTP (server.go). The caller re-reads the file under the lock before it
// claims the restart (restartClaimRefusalLocked). Returns the refusal reason and a message, or ""
// and the credential's expiry when it is safe.
func (s *Server) savedCredentialRefusal(saved string, ok bool, p restartPrecondition, now time.Time) (string, string, time.Time) {
	if !ok {
		return restartRefusedSavedCredentialUnavailable, "this server has no saved callback credential that a restarted agent could load", time.Time{}
	}
	if s.jwtValidator == nil {
		return restartRefusedSavedCredentialInvalid, "this agent cannot verify its saved callback credential", time.Time{}
	}
	claims, err := s.jwtValidator.ValidateNodeCallbackToken(saved)
	if err != nil {
		return restartRefusedSavedCredentialInvalid, "the saved callback credential is not valid for this server", time.Time{}
	}
	if claims.CallbackGeneration != p.generation {
		return restartRefusedSavedCredentialGeneration, "the saved callback credential belongs to a different credential generation", time.Time{}
	}
	if claims.ExpiresAt == nil || claims.ExpiresAt.Time.Sub(now) < p.minValid {
		return restartRefusedSavedCredentialExpiringSoon, "the saved callback credential expires too soon", time.Time{}
	}
	return "", "", claims.ExpiresAt.Time
}

// errSavedCredentialChanged is returned when renewal or repair replaced the saved credential
// between the check and the claim. The restart is not claimed; the control plane may ask again.
var errSavedCredentialChanged = fmt.Errorf("the saved callback credential changed while it was being checked; ask again")

// restartClaimRefusalLocked is the last check before the restart is claimed, under
// nodeCallbackMu, the lock renewal and repair hold while they persist and adopt. The file must
// still hold exactly the credential that was validated, and that credential must still last the
// requested time measured now, so time spent waiting for the lock or the JWKS cannot shrink the
// margin. After the claim those writers only ever replace the file with a newer credential of the
// same generation, persisted before it is adopted.
func (s *Server) restartClaimRefusalLocked(validated string, expiresAt time.Time, p restartPrecondition, now time.Time) (string, string, error) {
	current, ok := s.readSavedNodeCallbackTokenLocked()
	if !ok || current != validated {
		return "", "", errSavedCredentialChanged
	}
	if expiresAt.Sub(now) < p.minValid {
		return restartRefusedSavedCredentialExpiringSoon, "the saved callback credential expires too soon", nil
	}
	return "", "", nil
}
