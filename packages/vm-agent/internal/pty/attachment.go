package pty

import (
	"fmt"
	"io"
	"log/slog"
	"time"
)

// OrphanSession marks a session as orphaned and starts a cleanup timer.
// Called when a WebSocket disconnects to keep the session alive temporarily.
func (m *Manager) OrphanSession(sessionID string) {
	m.orphanSession(sessionID, nil)
}

// Attachment identifies one installation of a live writer, including the PTY
// incarnation. It is opaque so stale connections cannot detach a newer owner.
type Attachment struct{ session *Session }

// SetWriter enables live output after scrollback replay, only if this
// attachment still owns the session. A delayed replay must not reclaim it.
func (a *Attachment) SetWriter(writer io.Writer) bool {
	if a == nil {
		return false
	}
	s := a.session
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.attachment != a {
		return false
	}
	s.attachedWriter = writer
	return true
}

// OrphanAttachment detaches and starts cleanup only if attachment still owns the
// writer. The comparison and orphan transition share the attach/timer locks.
func (m *Manager) OrphanAttachment(attachment *Attachment) bool {
	if attachment == nil {
		return false
	}
	return m.orphanSession(attachment.session.ID, attachment)
}

func (m *Manager) orphanSession(sessionID string, attachment *Attachment) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	session := m.sessions[sessionID]
	if session == nil {
		return false
	}
	session.mu.Lock()
	defer session.mu.Unlock()
	if attachment != nil && (attachment.session != session || session.attachment != attachment) {
		return false
	}
	session.attachment = nil
	session.attachedWriter = nil
	session.IsOrphaned = true
	session.OrphanedAt = time.Now()
	if session.orphanTimer != nil {
		session.orphanTimer.Stop()
		session.orphanTimer = nil
	}
	if m.gracePeriod > 0 {
		// Capture this orphan interval so an already-fired old timer cannot reap a
		// later attachment's orphan interval (Timer.Stop cannot join its callback).
		orphanedAt := session.OrphanedAt
		session.orphanTimer = time.AfterFunc(m.gracePeriod, func() { m.cleanupOrphanedSessionAt(session, orphanedAt) })
	}
	slog.Info("Session orphaned", "sessionID", sessionID, "gracePeriod", m.gracePeriod)
	return true
}

// CloseAttachment preserves legacy single-terminal immediate cleanup, but only
// while its connection still owns the PTY. Closing happens outside the locks.
func (m *Manager) CloseAttachment(attachment *Attachment) error {
	if attachment == nil {
		return nil
	}
	m.mu.Lock()
	session := m.sessions[attachment.session.ID]
	if session != attachment.session {
		m.mu.Unlock()
		return nil
	}
	session.mu.Lock()
	if session.attachment != attachment {
		session.mu.Unlock()
		m.mu.Unlock()
		return nil
	}
	session.attachment = nil
	session.attachedWriter = nil
	delete(m.sessions, session.ID)
	session.mu.Unlock()
	m.mu.Unlock()
	return session.Close()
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
	session, _, err := m.AttachSession(sessionID, nil)
	return session, err
}

// AttachSession atomically replaces the writer and cancels orphan cleanup.
// Every call returns a distinct token, even when the same writer is reused.
func (m *Manager) AttachSession(sessionID string, writer io.Writer) (*Session, *Attachment, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	session := m.sessions[sessionID]
	if session == nil {
		return nil, nil, fmt.Errorf("session not found: %s", sessionID)
	}
	session.mu.Lock()
	defer session.mu.Unlock()
	if session.orphanTimer != nil {
		session.orphanTimer.Stop()
		session.orphanTimer = nil
	}
	session.IsOrphaned = false
	session.OrphanedAt = time.Time{}
	attachment := &Attachment{session: session}
	session.attachment = attachment
	session.attachedWriter = writer
	slog.Info("Session reattached", "sessionID", sessionID)
	return session, attachment, nil
}

// cleanupOrphanedSession is called by the orphan timer to remove a session.
func (m *Manager) cleanupOrphanedSession(sessionID string) {
	session := m.GetSession(sessionID)
	if session != nil {
		m.cleanupOrphanedSessionAt(session, time.Time{})
	}
}

func (m *Manager) cleanupOrphanedSessionAt(expected *Session, orphanedAt time.Time) {
	m.mu.Lock()
	session := m.sessions[expected.ID]
	if session != expected {
		m.mu.Unlock()
		return
	}
	session.mu.RLock()
	stillOrphaned := session.IsOrphaned && (orphanedAt.IsZero() || session.OrphanedAt.Equal(orphanedAt))
	session.mu.RUnlock()
	if !stillOrphaned {
		m.mu.Unlock()
		return
	}
	delete(m.sessions, session.ID)
	m.mu.Unlock()
	slog.Info("Cleaning up orphaned session", "sessionID", session.ID)
	_ = session.Close()
}
