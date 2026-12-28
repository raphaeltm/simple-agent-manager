package machine

// The lifecycle of a chat's SAM tools listener: stop, resume, and a delivery the slot's agent
// refused (see sam_tools.go for the listeners and the deliveries).

import (
	"context"
	"log/slog"
	"sync"
)

// chatLifecycleLock holds the workspace's chat stops and resumes in order, across their call to the
// slot's agent: an earlier stop answered late must not close the listener of a chat that resumed
// after it.
func (m *slotManager) chatLifecycleLock(workspaceID string) func() {
	m.mu.Lock()
	l := m.chatLifecycle[workspaceID]
	if l == nil {
		l = &sync.Mutex{}
		m.chatLifecycle[workspaceID] = l
	}
	m.mu.Unlock()
	l.Lock()
	return l.Unlock
}

// stoppingSessionTools returns the delivery a chat has before its stop is passed on, so the stop can
// be applied to that delivery only (stopSessionTools).
func (m *slotManager) stoppingSessionTools(workspaceID, sessionID string) string {
	slot := m.get(workspaceID)
	if slot == nil {
		return ""
	}
	return slot.SamTools[sessionID].Delivered
}

// stopSessionTools closes a stopped chat's listener and marks it stopped, unless a new delivery has
// replaced the entry since. The token stays: a stopped chat can resume from the slot's own copy of
// its address, with no new delivery (resumeSessionTools). A suspended chat keeps its listener open.
func (m *slotManager) stopSessionTools(workspaceID, sessionID, delivered string) {
	if delivered == "" {
		return
	}
	defer m.lock(workspaceID)()
	slot := m.get(workspaceID)
	if slot == nil || slot.SamTools[sessionID].Delivered != delivered {
		return
	}
	m.dropSessionListener(workspaceID, sessionID)
	if err := m.change(workspaceID, func(s *Slot) {
		if chat, ok := s.SamTools[sessionID]; ok && chat.Delivered == delivered {
			chat.Stopped = true
			s.SamTools[sessionID] = chat
		}
	}); err != nil {
		slog.Error("machine: a stopped chat is not marked stopped; its listener reopens at the next check",
			"workspaceId", workspaceID, "sessionId", sessionID, "error", err)
	}
}

// resumeSessionTools reopens a stopped chat's listener at the address its agent already has, before
// the resume reaches the slot. It returns the delivery it resumed ("" when the chat was not stopped
// here), so a refused resume can stop it again.
func (m *slotManager) resumeSessionTools(ctx context.Context, workspaceID, sessionID string) string {
	defer m.lock(workspaceID)()
	slot := m.get(workspaceID)
	if slot == nil || slot.Deleting {
		return ""
	}
	chat, ok := slot.SamTools[sessionID]
	if !ok || !chat.Stopped {
		return ""
	}
	if err := m.change(workspaceID, func(s *Slot) {
		if c, ok := s.SamTools[sessionID]; ok && c.Delivered == chat.Delivered {
			c.Stopped = false
			s.SamTools[sessionID] = c
		}
	}); err != nil {
		slog.Error("machine: a resumed chat's SAM tools stay stopped", "workspaceId", workspaceID, "sessionId", sessionID, "error", err)
		return ""
	}
	if err := m.ensureSamTools(ctx, workspaceID); err != nil {
		slog.Error("machine: a resumed chat's SAM tools listener is not open yet", "workspaceId", workspaceID, "sessionId", sessionID, "error", err)
	}
	return chat.Delivered
}

// refusedSessionTools runs when the slot's agent refused a delivery to a chat that was not running
// here before it (new, or stopped). The chat is not running after the refusal either, whether or not
// the slot's agent kept the entry, so its listener closes as a stopped chat's does; a resume or the
// next delivery opens it again at the same address.
func (m *slotManager) refusedSessionTools(workspaceID, sessionID string, before SlotSamTools, hadBefore bool) {
	if hadBefore && !before.Stopped {
		return
	}
	slot := m.get(workspaceID)
	if slot == nil {
		return
	}
	m.stopSessionTools(workspaceID, sessionID, slot.SamTools[sessionID].Delivered)
}
