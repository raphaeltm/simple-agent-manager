package server

import (
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/workspace/vm-agent/internal/config"
)

// Repair delivers a fresh callback identity to the SAME host. Management auth
// is independent of callbacks, so this works with an expired/rejected node token.
// It never restarts an agent, session, container or deployment engine.
func (s *Server) handleRepairCallbacks(w http.ResponseWriter, r *http.Request) {
	if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
		writeError(w, http.StatusUnauthorized, "node management bearer token required")
		return
	}
	if !s.requireNodeEventAuth(w, r) {
		return
	}
	if s.config.IsStandaloneMode() || s.config.CallbackTokenFile == "" {
		writeError(w, http.StatusConflict, "durable node callback repair is not configured")
		return
	}
	limit := s.config.NodeCallbackRepairBodyBytes
	if limit <= 0 {
		limit = config.DefaultNodeCallbackRepairBodyBytes
	}
	var body struct {
		CallbackToken string `json:"callbackToken"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, int64(limit)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid callback repair body")
		return
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		writeError(w, http.StatusBadRequest, "expected one callback repair body")
		return
	}
	claims, err := s.jwtValidator.ValidateNodeCallbackToken(body.CallbackToken)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid node callback credential")
		return
	}
	s.nodeCallbackMu.Lock()
	defer s.nodeCallbackMu.Unlock()
	now := nowUTC()
	if s.nodeRepairNow != nil {
		now = s.nodeRepairNow()
	}
	interval := s.config.NodeCallbackRepairMinInterval
	if interval <= 0 {
		interval = config.DefaultNodeCallbackRepairMinInterval
	}
	if !s.nodeRepairLastAt.IsZero() && now.Sub(s.nodeRepairLastAt) < interval {
		writeError(w, http.StatusTooManyRequests, "node callback repair was just applied; wait before retrying")
		return
	}
	current, ok := decodeCallbackTokenClaims(s.getCallbackToken())
	if !ok || current.CallbackGeneration != claims.CallbackGeneration {
		writeError(w, http.StatusConflict, "node callback generation does not match this runtime")
		return
	}
	if err := persistNodeCallbackToken(s.config.CallbackTokenFile, body.CallbackToken); err != nil {
		writeError(w, http.StatusInternalServerError, "could not persist node callback credential")
		return
	}
	s.setCallbackToken(body.CallbackToken)
	s.callbackRevision++
	s.nodeRepairLastAt = now
	s.errorReporter.ResumeWithNodeCredential(body.CallbackToken)
	s.messageReportersMu.RLock()
	for _, reporter := range s.messageReporters {
		reporter.ResumeNodeCallbacks()
	}
	s.messageReportersMu.RUnlock()
	s.callbacksTerminal.Store(false)
	select {
	case s.callbackResumeC <- struct{}{}:
	default:
	}
	slog.Info("Node callback credential repaired through authenticated management channel")
	writeJSON(w, http.StatusOK, map[string]bool{"accepted": true, "callbacksResumed": true})
}

// Preserve the credential captured by this request: a delayed heartbeat response
// must not overwrite an operator's newer repair. Persist before publishing it.
func (s *Server) refreshNodeCallbackToken(previous string, revision uint64, fresh string) error {
	if s.jwtValidator == nil {
		return fmt.Errorf("node callback validator unavailable")
	}
	claims, err := s.jwtValidator.ValidateNodeCallbackToken(fresh)
	if err != nil {
		return fmt.Errorf("invalid refreshed node callback credential")
	}
	s.nodeCallbackMu.Lock()
	defer s.nodeCallbackMu.Unlock()
	if s.getCallbackToken() != previous || s.callbackRevision != revision || s.controlPlaneCallbacksStopped() {
		return nil
	}
	current, ok := decodeCallbackTokenClaims(previous)
	if !ok || current.CallbackGeneration != claims.CallbackGeneration {
		return fmt.Errorf("refreshed node callback generation mismatch")
	}
	// Standalone coding processes share the server UID: never persist node identity there.
	if s.config.CallbackTokenFile != "" && !s.config.IsStandaloneMode() {
		if err := persistNodeCallbackToken(s.config.CallbackTokenFile, fresh); err != nil {
			return err
		}
	}
	s.setCallbackToken(fresh)
	s.callbackRevision++
	slog.Info("Callback token refreshed via heartbeat response")
	return nil
}

// Replace the configured private credential file, never a request-supplied path.
// Same-directory rename gives atomic replacement; sync both data and directory
// so an accepted repair also survives a supervised process or host restart.
func persistNodeCallbackToken(path, token string) error {
	if strings.TrimSpace(token) == "" {
		return fmt.Errorf("empty callback credential")
	}
	if info, err := os.Lstat(path); err == nil && !info.Mode().IsRegular() {
		return fmt.Errorf("callback credential file is not regular")
	} else if err != nil && !os.IsNotExist(err) {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(path), ".node-callback-*")
	if err != nil {
		return err
	}
	name := file.Name()
	defer os.Remove(name)
	defer file.Close()
	if _, err = file.WriteString(token); err != nil {
		return err
	}
	if err = file.Sync(); err != nil {
		return err
	}
	if err = file.Close(); err != nil {
		return err
	}
	if err = os.Rename(name, path); err != nil {
		return err
	}
	dir, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func (s *Server) nodeCallbackIdentity() (string, uint64) {
	s.nodeCallbackMu.Lock()
	defer s.nodeCallbackMu.Unlock()
	return s.getCallbackToken(), s.callbackRevision
}
