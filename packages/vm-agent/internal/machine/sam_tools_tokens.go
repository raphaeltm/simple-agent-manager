package machine

// The kept SAM MCP tokens of a slot's chats: the broker's renewal with a stand-in, and the exchange
// after a restart or rebuild (see sam_tools.go for the listeners).

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"log/slog"
	"maps"
	"net/http"
	"strings"
)

// samToolsByStandIn finds the chat whose stand-in this is, in the record of the slot that sent it
// only, compared in constant time.
func (s *Slot) samToolsByStandIn(standIn string) (string, SlotSamTools, bool) {
	var foundID string
	var found SlotSamTools
	for sessionID, chat := range s.SamTools {
		if chat.StandIn != "" && subtle.ConstantTimeCompare([]byte(chat.StandIn), []byte(standIn)) == 1 {
			foundID, found = sessionID, chat
		}
	}
	return foundID, found, foundID != ""
}

// keepRenewedToken stores a renewed token, unless the chat's token changed meanwhile (a new
// delivery, a renewal or a rotation), whose token then stays. stored says which happened.
func (m *slotManager) keepRenewedToken(workspaceID, sessionID, previous, renewed string) (stored bool, err error) {
	err = m.change(workspaceID, func(s *Slot) {
		if chat, ok := s.SamTools[sessionID]; ok && chat.Token == previous {
			chat.Token = renewed
			s.SamTools[sessionID] = chat
			stored = true
		}
	})
	return stored && err == nil, err
}

// samToolsRotationRounds bounds how often a chat's rotation starts over with a token that a renewal
// stored while the previous exchange was under way.
const samToolsRotationRounds = 3

// rotateSamTools swaps every chat's token of the workspace for one of its new callback generation,
// before the restart reaches the slot, whose agent then restarts the chats' agents.
func (m *slotManager) rotateSamTools(ctx context.Context, workspaceID, callbackToken string) {
	slot := m.get(workspaceID)
	if slot == nil || len(slot.SamTools) == 0 || strings.TrimSpace(callbackToken) == "" {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, samToolsRotationBudget)
	defer cancel()
	rotated := 0
	for sessionID, chat := range slot.SamTools {
		if m.rotateChatSamTools(ctx, workspaceID, sessionID, callbackToken, chat) {
			rotated++
		}
	}
	slog.Info("machine: rotated the SAM MCP tokens of a restarted workspace", "workspaceId", workspaceID,
		"rotated", rotated, "chats", len(slot.SamTools))
}

// rotateChatSamTools exchanges one chat's token. When a renewal stored a newer token of the old
// generation while the exchange was under way, the result is not stored over it, and that token is
// exchanged in turn: otherwise the listener would go on with a token SAM retires. A new delivery
// meanwhile ends it, because SAM delivers tokens of the new generation.
func (m *slotManager) rotateChatSamTools(ctx context.Context, workspaceID, sessionID, callbackToken string, chat SlotSamTools) bool {
	for range samToolsRotationRounds {
		token, ok := m.samTools.rotator.Rotate(ctx, workspaceID, sessionID, callbackToken, chat.Token)
		if !ok {
			return false
		}
		stored, err := m.keepRenewedToken(workspaceID, sessionID, chat.Token, token)
		if err != nil {
			slog.Error("machine: rotated SAM MCP token not recorded", "workspaceId", workspaceID, "sessionId", sessionID, "error", err)
			return false
		}
		if stored {
			return true
		}
		slot := m.get(workspaceID)
		if slot == nil {
			return false
		}
		now, ok := slot.SamTools[sessionID]
		if !ok || now.Delivered != chat.Delivered || now.Token == chat.Token {
			return false
		}
		chat = now
	}
	slog.Warn("machine: a chat's SAM MCP token kept changing while it was rotated; it is rotated at the next restart",
		"workspaceId", workspaceID, "sessionId", sessionID)
	return false
}

func cloneSamTools(chats map[string]SlotSamTools) map[string]SlotSamTools {
	if chats == nil {
		return nil
	}
	return maps.Clone(chats)
}

// renewSamToolsToken passes on a slot's MCP token renewal that names a stand-in: SAM gets the real
// token, and the slot gets its stand-in back in place of the renewed token, which stays here.
func (b *broker) renewSamToolsToken(w http.ResponseWriter, r *http.Request, slot *Slot, path string, renewal brokerRenewal) {
	sessionID, chat, ok := slot.samToolsByStandIn(renewal.McpToken)
	if !ok {
		slog.Warn("machine: renewal refused: stand-in unknown to this slot", "workspaceId", slot.WorkspaceID, "action", "rejected")
		reply(w, http.StatusUnauthorized, map[string]string{"error": "INVALID_TOKEN", "message": "unknown SAM MCP token"})
		return
	}
	renewal.McpToken = chat.Token
	body, _ := json.Marshal(renewal)
	status, header, answer, err := b.send(r, path, r.Header.Get("Authorization"), body)
	if err != nil {
		slog.Warn("machine: SAM tools renewal not answered", "workspaceId", slot.WorkspaceID, "error", err)
		reply(w, http.StatusBadGateway, map[string]string{"error": "SAM could not be reached"})
		return
	}
	var parsed map[string]json.RawMessage
	var renewed struct {
		Token string `json:"token"`
	}
	if status == http.StatusOK && json.Unmarshal(answer, &parsed) == nil && json.Unmarshal(answer, &renewed) == nil &&
		strings.TrimSpace(renewed.Token) != "" {
		if _, err := b.slots.keepRenewedToken(slot.WorkspaceID, sessionID, chat.Token, strings.TrimSpace(renewed.Token)); err != nil {
			slog.Error("machine: renewed SAM MCP token not recorded", "workspaceId", slot.WorkspaceID, "sessionId", sessionID, "error", err)
			reply(w, http.StatusBadGateway, map[string]string{"error": "renewal not recorded"})
			return
		}
		parsed["token"], _ = json.Marshal(chat.StandIn)
		answer, _ = json.Marshal(parsed)
	} else if strings.Contains(string(answer), chat.Token) {
		answer = []byte(`{"error":"unexpected answer"}`) // never hand a real token to the slot
		status = http.StatusBadGateway
	}
	w.Header().Set("Content-Type", header.Get("Content-Type"))
	w.WriteHeader(status)
	_, _ = w.Write(answer)
}
