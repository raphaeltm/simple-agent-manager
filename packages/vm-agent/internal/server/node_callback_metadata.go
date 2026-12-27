package server

import (
	"io"
	"os"

	"github.com/workspace/vm-agent/internal/config"
)

// Timestamps are Unix seconds. Missing fields mean unknown, including old or
// unreadable credentials. Never expose a credential, fingerprint or host path.
type nodeCallbackCredentialMetadata struct {
	IssuedAt          *int64 `json:"issuedAt,omitempty"`
	ExpiresAt         *int64 `json:"expiresAt,omitempty"`
	PersistedIssuedAt *int64 `json:"persistedIssuedAt,omitempty"`
}

// Repair and heartbeat renewal both persist before adoption under nodeCallbackMu.
// Take that same lock so diagnostics observe one complete transition, including
// the case where a file rename succeeded but the following directory sync failed.
func (s *Server) nodeCallbackCredentialMetadata() nodeCallbackCredentialMetadata {
	s.nodeCallbackMu.Lock()
	defer s.nodeCallbackMu.Unlock()

	var metadata nodeCallbackCredentialMetadata
	if issued, expires, ok := callbackTokenLifetime(s.getCallbackToken()); ok {
		iat, exp := issued.Unix(), expires.Unix()
		metadata.IssuedAt, metadata.ExpiresAt = &iat, &exp
	}
	if s.config.IsStandaloneMode() || s.config.CallbackTokenFile == "" {
		return metadata
	}
	// Reject non-regular paths before Open: a FIFO could otherwise block while
	// holding the identity lock. The configured host-private directory is trusted.
	if info, err := os.Lstat(s.config.CallbackTokenFile); err != nil || !info.Mode().IsRegular() {
		return metadata
	}
	file, err := os.Open(s.config.CallbackTokenFile)
	if err != nil {
		return metadata
	}
	defer file.Close()
	if info, err := file.Stat(); err != nil || !info.Mode().IsRegular() {
		return metadata
	}
	data, err := io.ReadAll(io.LimitReader(file, config.MaxNodeCallbackRepairBodyBytes+1))
	if err != nil || len(data) > config.MaxNodeCallbackRepairBodyBytes {
		return metadata
	}
	if issued, _, ok := callbackTokenLifetime(string(data)); ok {
		iat := issued.Unix()
		metadata.PersistedIssuedAt = &iat
	}
	return metadata
}
