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

// Reasons a restart is refused because the saved credential would not keep the server reporting.
// The control plane maps each to a plain next step (apps/api restart-credential-gate.ts); keep the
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
	if err := decoder.Decode(&body); err != nil || decoder.More() {
		return restartPrecondition{}, fmt.Errorf("restart request needs one savedCallbackCredential precondition")
	}
	saved := body.SavedCallbackCredential
	if saved == nil || saved.MinValidSeconds <= 0 || len(saved.CallbackGeneration) == 0 {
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

// savedCredentialRefusalLocked answers whether the credential a restarted agent would load is one
// the control plane accepts (verifyCallbackToken: signature, type, scope, this node, not expired,
// and the control plane's current generation) for at least the requested time. The caller holds
// nodeCallbackMu, the lock renewal and repair hold while they persist and adopt, so the answer
// cannot be overtaken between this check and the restart claim. After the claim those writers
// only ever replace the file with a newer credential of the same generation, persisted before it
// is adopted. Returns the refusal reason and a message, or "" when the restart is safe.
func (s *Server) savedCredentialRefusalLocked(p restartPrecondition, now time.Time) (string, string) {
	saved, ok := s.readSavedNodeCallbackTokenLocked()
	if !ok {
		return restartRefusedSavedCredentialUnavailable, "this server has no saved callback credential that a restarted agent could load"
	}
	if s.jwtValidator == nil {
		return restartRefusedSavedCredentialInvalid, "this agent cannot verify its saved callback credential"
	}
	claims, err := s.jwtValidator.ValidateNodeCallbackToken(saved)
	if err != nil {
		return restartRefusedSavedCredentialInvalid, "the saved callback credential is not valid for this server"
	}
	if claims.CallbackGeneration != p.generation {
		return restartRefusedSavedCredentialGeneration, "the saved callback credential belongs to a different credential generation"
	}
	if claims.ExpiresAt == nil || claims.ExpiresAt.Time.Sub(now) < p.minValid {
		return restartRefusedSavedCredentialExpiringSoon, "the saved callback credential expires too soon"
	}
	return "", ""
}
