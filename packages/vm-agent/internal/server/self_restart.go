package server

import (
	"log/slog"
	"net/http"
	"os"
	"syscall"
	"time"
)

// selfRestartSignal ends this process through its normal SIGTERM shutdown path; systemd
// (Restart=always in the cloud-init unit) starts a fresh agent. Replaced in tests.
var selfRestartSignal = func() error { return syscall.Kill(os.Getpid(), syscall.SIGTERM) }

// handleRestartAgent serves POST /admin/restart-agent: an Operations-approved restart of this
// VM agent. Only a node-scoped management token may call it. Refused in standalone
// (cf-container) mode, where no supervisor would start the agent again.
//
// A restarted agent loads the saved callback credential (CALLBACK_TOKEN_FILE). If that credential
// is missing, invalid, of a retired generation or about to expire, the new process cannot report
// and the server goes silent. So every request carries a precondition, and the restart is refused
// unless the saved credential satisfies it (restart_credential_check.go). The check and the
// restart claim happen under nodeCallbackMu.
//
// The control plane signs this token for the approving Operations superadmin, not the node
// owner: requireNodeEventAuth checks only that it is node-scoped and bound to this node, so the
// token subject must not be read as the owner here.
//
// The signal runs on a resource-lifetime goroutine after the 202 is written, never on the
// request context, so the response reaches the control plane before the process exits
// (rule 71). Repeated requests while one is pending are idempotent.
func (s *Server) handleRestartAgent(w http.ResponseWriter, r *http.Request) {
	if !s.requireNodeEventAuth(w, r) {
		return
	}
	if s.config != nil && s.config.IsStandaloneMode() {
		writeError(w, http.StatusConflict, "agent restart is not supported in standalone mode")
		return
	}
	precondition, err := parseRestartPrecondition(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.nodeCallbackMu.Lock()
	if s.selfRestartRequested.Load() {
		s.nodeCallbackMu.Unlock()
		writeJSON(w, http.StatusAccepted, map[string]interface{}{"accepted": true, "alreadyRequested": true})
		return
	}
	saved, ok := s.readSavedNodeCallbackTokenLocked()
	s.nodeCallbackMu.Unlock()

	// Validated without the lock: it can fetch the JWKS.
	reason, message, expiresAt := s.savedCredentialRefusal(saved, ok, precondition, s.restartNow())
	if reason != "" {
		refuseRestart(w, reason, message)
		return
	}

	if s.restartCheckedHook != nil {
		s.restartCheckedHook()
	}

	s.nodeCallbackMu.Lock()
	if s.selfRestartRequested.Load() {
		s.nodeCallbackMu.Unlock()
		writeJSON(w, http.StatusAccepted, map[string]interface{}{"accepted": true, "alreadyRequested": true})
		return
	}
	reason, message, err = s.restartClaimRefusalLocked(saved, expiresAt, precondition, s.restartNow())
	if err != nil || reason != "" {
		s.nodeCallbackMu.Unlock()
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, err.Error())
			return
		}
		refuseRestart(w, reason, message)
		return
	}
	s.selfRestartRequested.Store(true)
	s.nodeCallbackMu.Unlock()

	delay := time.Duration(0)
	if s.config != nil {
		delay = s.config.SelfRestartDelay
	}
	writeJSON(w, http.StatusAccepted, map[string]interface{}{"accepted": true, "restartInMs": delay.Milliseconds()})
	go func() {
		time.Sleep(delay)
		slog.Warn("Operations-approved vm-agent restart: signalling self for a supervised restart")
		if err := selfRestartSignal(); err != nil {
			slog.Error("vm-agent self restart signal failed", "error", err)
			s.selfRestartRequested.Store(false)
		}
	}()
}

func (s *Server) restartNow() time.Time {
	if s.nodeRepairNow != nil {
		return s.nodeRepairNow()
	}
	return nowUTC()
}

func refuseRestart(w http.ResponseWriter, reason, message string) {
	slog.Warn("Refused Operations-approved vm-agent restart: saved callback credential would not keep reporting",
		"reason", reason)
	writeJSON(w, http.StatusConflict, map[string]string{"error": message, "reason": reason})
}
