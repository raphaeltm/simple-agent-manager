package pty

import (
	"fmt"
	"log/slog"
	"time"
)

// OrphanSession marks a session as orphaned and starts a cleanup timer.
// Called when a WebSocket disconnects to keep the session alive temporarily.
func (m *Manager) OrphanSession(sessionID string) {
	m.mu.Lock()
	session, ok := m.sessions[sessionID]
	if !ok {
		m.mu.Unlock()
		return
	}

	session.mu.Lock()
	session.IsOrphaned = true
	session.OrphanedAt = time.Now()
	session.attachedWriter = nil

	// Stop any prior orphan timer before creating a new one.
	if session.orphanTimer != nil {
		session.orphanTimer.Stop()
		session.orphanTimer = nil
	}
	session.mu.Unlock()

	if m.gracePeriod > 0 {
		// Start orphan timer — cleanup after grace period.
		timer := time.AfterFunc(m.gracePeriod, func() {
			m.cleanupOrphanedSession(sessionID)
		})
		session.mu.Lock()
		session.orphanTimer = timer
		session.mu.Unlock()
		slog.Info("Session orphaned, will cleanup after grace period", "sessionID", sessionID, "gracePeriod", m.gracePeriod)
	} else {
		slog.Info("Session orphaned, automatic cleanup disabled", "sessionID", sessionID)
	}
	m.mu.Unlock()
}

// OrphanSessions marks multiple sessions as orphaned in batch.
func (m *Manager) OrphanSessions(sessionIDs []string) {
	for _, id := range sessionIDs {
		m.OrphanSession(id)
	}
}

// ReattachSession reattaches to an orphaned session, cancelling the cleanup timer.
// Returns the session if successful, error if session not found or already exited.
func (m *Manager) ReattachSession(sessionID string) (*Session, error) {
	m.mu.Lock()
	session, ok := m.sessions[sessionID]
	if !ok {
		m.mu.Unlock()
		return nil, fmt.Errorf("session not found: %s", sessionID)
	}

	session.mu.Lock()

	// Stop the orphan timer if it exists
	if session.orphanTimer != nil {
		session.orphanTimer.Stop()
		session.orphanTimer = nil
	}

	// Clear orphan state
	session.IsOrphaned = false
	session.OrphanedAt = time.Time{}
	session.mu.Unlock()
	m.mu.Unlock()

	slog.Info("Session reattached", "sessionID", sessionID)
	return session, nil
}

// cleanupOrphanedSession is called by the orphan timer to remove a session.
func (m *Manager) cleanupOrphanedSession(sessionID string) {
	m.mu.Lock()
	session, ok := m.sessions[sessionID]
	if !ok {
		m.mu.Unlock()
		return
	}

	// Only cleanup if still orphaned (could have been reattached in the meantime)
	session.mu.RLock()
	stillOrphaned := session.IsOrphaned
	session.mu.RUnlock()

	if !stillOrphaned {
		m.mu.Unlock()
		return
	}

	delete(m.sessions, sessionID)
	m.mu.Unlock()

	slog.Info("Cleaning up orphaned session", "sessionID", sessionID)
	_ = session.Close()
}
