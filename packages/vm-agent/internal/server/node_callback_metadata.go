package server

import (
	"io"
	"os"
	"strings"

	"github.com/workspace/vm-agent/internal/config"
)

// Timestamps are Unix seconds. Missing fields mean unknown, including old or
// unreadable credentials. Never expose a credential, fingerprint or host path.
//
// RestartCheck tells the control plane that this build checks its saved credential before an
// Operations-approved restart (restart_credential_check.go). Builds without it restart blind, so
// the control plane refuses to restart them.
type nodeCallbackCredentialMetadata struct {
	IssuedAt          *int64 `json:"issuedAt,omitempty"`
	ExpiresAt         *int64 `json:"expiresAt,omitempty"`
	PersistedIssuedAt *int64 `json:"persistedIssuedAt,omitempty"`
	RestartCheck      bool   `json:"restartCheck"`
}

// Repair and heartbeat renewal both persist before adoption under nodeCallbackMu.
// Take that same lock so diagnostics observe one complete transition, including
// the case where a file rename succeeded but the following directory sync failed.
func (s *Server) nodeCallbackCredentialMetadata() nodeCallbackCredentialMetadata {
	s.nodeCallbackMu.Lock()
	defer s.nodeCallbackMu.Unlock()

	metadata := nodeCallbackCredentialMetadata{RestartCheck: true}
	if issued, expires, ok := callbackTokenLifetime(s.getCallbackToken()); ok {
		iat, exp := issued.Unix(), expires.Unix()
		metadata.IssuedAt, metadata.ExpiresAt = &iat, &exp
	}
	saved, ok := s.readSavedNodeCallbackTokenLocked()
	if !ok {
		return metadata
	}
	if issued, _, ok := callbackTokenLifetime(saved); ok {
		iat := issued.Unix()
		metadata.PersistedIssuedAt = &iat
	}
	return metadata
}

// readSavedNodeCallbackTokenLocked returns the credential a restarted agent would load
// (config.loadCallbackToken reads the same file). The caller holds nodeCallbackMu. False means
// there is no readable saved credential: standalone mode, no configured file, a non-regular path,
// or a read error.
func (s *Server) readSavedNodeCallbackTokenLocked() (string, bool) {
	if s.config == nil || s.config.IsStandaloneMode() || s.config.CallbackTokenFile == "" {
		return "", false
	}
	// Reject non-regular paths before Open: a FIFO could otherwise block while
	// holding the identity lock. The configured host-private directory is trusted.
	if info, err := os.Lstat(s.config.CallbackTokenFile); err != nil || !info.Mode().IsRegular() {
		return "", false
	}
	file, err := os.Open(s.config.CallbackTokenFile)
	if err != nil {
		return "", false
	}
	defer file.Close()
	if info, err := file.Stat(); err != nil || !info.Mode().IsRegular() {
		return "", false
	}
	data, err := io.ReadAll(io.LimitReader(file, config.MaxNodeCallbackRepairBodyBytes+1))
	if err != nil || len(data) > config.MaxNodeCallbackRepairBodyBytes {
		return "", false
	}
	// Mirror config.loadCallbackToken, which trims what it reads (cloud-init writes a newline).
	token := strings.TrimSpace(string(data))
	return token, token != ""
}
