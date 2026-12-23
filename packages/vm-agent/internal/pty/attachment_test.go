package pty

import (
	"io"
	"testing"
	"time"
)

func TestAttachmentOwnershipGuardsOrphanTimer(t *testing.T) {
	m := NewManager(ManagerConfig{GracePeriod: time.Hour})
	session := &Session{ID: "shared"}
	m.sessions[session.ID] = session
	t.Cleanup(func() { m.CloseAllSessions() })
	_, a, err := m.AttachSession(session.ID, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	_, b, err := m.AttachSession(session.ID, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if a == b {
		t.Fatal("each attach must receive a distinct token even with the same writer")
	}
	if a.SetWriter(nil) {
		t.Fatal("stale replay replaced the current writer")
	}
	if m.OrphanAttachment(a) {
		t.Fatal("stale attachment orphaned current owner")
	}
	session.mu.RLock()
	orphaned, timer, writer := session.IsOrphaned, session.orphanTimer, session.attachedWriter
	session.mu.RUnlock()
	if orphaned || timer != nil || writer == nil {
		t.Fatal("stale disconnect changed writer/orphan state or started a reap timer")
	}
	if !m.OrphanAttachment(b) {
		t.Fatal("current owner failed to orphan")
	}
	session.mu.RLock()
	firstOrphanedAt, timer := session.OrphanedAt, session.orphanTimer
	session.mu.RUnlock()
	if timer == nil {
		t.Fatal("current owner did not start reap timer")
	}
	_, c, err := m.AttachSession(session.ID, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	session.mu.RLock()
	orphaned, timer = session.IsOrphaned, session.orphanTimer
	session.mu.RUnlock()
	if orphaned || timer != nil {
		t.Fatal("reattach did not cancel orphan timer")
	}
	if !m.OrphanAttachment(c) {
		t.Fatal("reattached owner failed to orphan")
	}
	m.cleanupOrphanedSessionAt(session, firstOrphanedAt)
	if m.GetSession(session.ID) != session {
		t.Fatal("already-fired old timer reaped a later orphan interval")
	}
}

func TestStaleAttachmentCannotAffectReusedSessionID(t *testing.T) {
	m := NewManager(ManagerConfig{GracePeriod: time.Hour})
	old := &Session{ID: "reused"}
	m.sessions[old.ID] = old
	_, stale, err := m.AttachSession(old.ID, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.CloseSession(old.ID); err != nil {
		t.Fatal(err)
	}
	current := &Session{ID: old.ID}
	m.sessions[current.ID] = current
	t.Cleanup(func() { m.CloseAllSessions() })
	_, owner, err := m.AttachSession(current.ID, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if m.OrphanAttachment(stale) {
		t.Fatal("stale token orphaned a different PTY incarnation")
	}
	if err := m.CloseAttachment(stale); err != nil {
		t.Fatal(err)
	}
	if m.GetSession(current.ID) != current {
		t.Fatal("stale token closed replacement")
	}
	if err := m.CloseAttachment(owner); err != nil {
		t.Fatal(err)
	}
	if m.GetSession(current.ID) != nil {
		t.Fatal("owner did not close PTY")
	}
}
