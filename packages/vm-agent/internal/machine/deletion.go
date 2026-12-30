package machine

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
)

const (
	maxRestartBody = 64 << 10
	// SAM numbers the runs of a workspace with ULIDs, which sort by age.
	generationLength = 26
)

var errSuperseded = errors.New("the workspace was restarted after this deletion was asked for")

// restartWorkspace remembers the run SAM starts before the slot's agent hears of it. SAM has moved
// the workspace to that run by then, so even a refused restart leaves the two in agreement.
func (s *server) restartWorkspace(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if s.managed(w, r, workspaceID) == nil {
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRestartBody))
	if err != nil {
		reply(w, http.StatusBadRequest, map[string]string{"error": "invalid workspace restart request"})
		return
	}
	var req struct {
		Generation    string `json:"evictionGeneration"`
		CallbackToken string `json:"callbackToken"`
	}
	// The slot's agent answers for a body that makes no sense. A restart carries its run's generation
	// with the run's token; the token is kept only when that run is not older than the one recorded, so
	// a restart that arrives late cannot put back a token a newer run retired. Both are recorded in one
	// step.
	kept := false
	if json.Unmarshal(body, &req) == nil && len(req.Generation) == generationLength {
		if err := s.slots.change(workspaceID, func(s *Slot) {
			if req.Generation < s.Generation {
				return
			}
			s.Generation = req.Generation
			if req.CallbackToken != "" {
				s.CallbackToken, kept = req.CallbackToken, true
			}
		}); err != nil {
			reply(w, http.StatusServiceUnavailable, map[string]string{"error": "restart not recorded: " + err.Error()})
			return
		}
	}
	// The restart retired the chats' tokens with the workspace's previous run. The slot's agent restarts
	// the chats' agents once it has the call, so the tokens this service keeps are swapped first.
	if kept {
		s.slots.rotateSamTools(r.Context(), workspaceID, req.CallbackToken)
	}
	r.Body = io.NopCloser(bytes.NewReader(body))
	s.proxy(w, r, workspaceID)
}

// markDeleting records that SAM ended one run of a workspace, and whether its files stay. A person's
// decision to delete them is final: a chat that is put to sleep later does not bring them back. In
// the same step it refuses creates from now on: one that is still on its way finds either its record
// marked, or this refusal.
func (m *slotManager) markDeleting(workspaceID, generation string, keepFiles bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	slot := m.slots[workspaceID]
	if slot != nil && generation < slot.Generation {
		return errSuperseded
	}
	m.deleted[workspaceID] = true
	if slot == nil || (keepFiles && slot.asleep()) {
		return nil
	}
	slot.KeepFiles = keepFiles && (slot.KeepFiles || !slot.Deleting)
	slot.Deleting = true
	return writeJSONFile(m.layout.SlotFile(workspaceID), slot)
}
