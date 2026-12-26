package machine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"
)

const (
	maxRestartBody = 64 << 10
	// SAM numbers the runs of a workspace with ULIDs, which sort by age.
	generationLength = 26
)

var (
	errSuperseded    = errors.New("the workspace was restarted after this deletion was asked for")
	errBackupExpired = errors.New("the backup of this workspace expired before it was deleted; SAM must ask again")
)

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
		Generation string `json:"evictionGeneration"`
	}
	// The slot's agent answers for a body that makes no sense.
	if json.Unmarshal(body, &req) == nil && len(req.Generation) == generationLength {
		if err := s.slots.change(workspaceID, func(s *Slot) { s.Generation = max(s.Generation, req.Generation) }); err != nil {
			reply(w, http.StatusServiceUnavailable, map[string]string{"error": "restart not recorded: " + err.Error()})
			return
		}
	}
	r.Body = io.NopCloser(bytes.NewReader(body))
	s.proxy(w, r, workspaceID)
}

// markDeleting records SAM's permission to delete one run of a workspace. An automatic deletion is
// allowed until its backup expires; asking again renews that. A person's decision has no end, and
// an automatic deletion that comes later does not give it one. In the same step it refuses creates
// from now on: one that is still on its way finds either its record marked, or this refusal.
func (m *slotManager) markDeleting(workspaceID, generation string, until time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	slot := m.slots[workspaceID]
	if slot != nil && generation < slot.Generation {
		return errSuperseded
	}
	m.deleted[workspaceID] = true
	if slot == nil {
		return nil
	}
	if !slot.Deleting || !slot.DeleteBefore.IsZero() {
		slot.DeleteBefore = until
	}
	slot.Deleting = true
	return writeJSONFile(m.layout.SlotFile(workspaceID), slot)
}

// permitted ends a deletion, first or repeated, when its permission does.
func (m *slotManager) permitted(ctx context.Context, workspaceID string) (context.Context, context.CancelFunc) {
	if slot := m.get(workspaceID); slot != nil && !slot.DeleteBefore.IsZero() {
		return context.WithDeadlineCause(ctx, slot.DeleteBefore, errBackupExpired)
	}
	return context.WithCancel(ctx)
}
