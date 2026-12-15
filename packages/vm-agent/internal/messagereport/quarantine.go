package messagereport

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"log/slog"
)

// QuarantinedMessage is an original outbox row with its recovery metadata.
// Export never changes the row or its original sequence/message identity.
type QuarantinedMessage struct {
	Message
	Sequence           int64  `json:"sequence"`
	QuarantinedAt      string `json:"quarantinedAt"`
	Reason             string `json:"reason"`
	SuccessorSessionID string `json:"successorSessionId"`
}

type QuarantinePage struct {
	Messages  []QuarantinedMessage `json:"messages"`
	NextAfter int64                `json:"nextAfter"`
	HasMore   bool                 `json:"hasMore"`
}

// ExportQuarantine pages by original outbox sequence. The configured transport
// batch size bounds each page; callers follow nextAfter while hasMore is true.
func (r *Reporter) ExportQuarantine(after int64) (QuarantinePage, error) {
	page := QuarantinePage{Messages: []QuarantinedMessage{}}
	if r == nil {
		return page, fmt.Errorf("messagereport: reporter unavailable")
	}
	return ExportQuarantineDatabase(r.db, r.cfg, after)
}

// ExportQuarantineDatabase also works when reporter startup refused a handoff.
func ExportQuarantineDatabase(db *sql.DB, cfg Config, after int64) (QuarantinePage, error) {
	page := QuarantinePage{Messages: []QuarantinedMessage{}}
	defaults := DefaultConfig()
	if cfg.BatchMaxSize <= 0 {
		cfg.BatchMaxSize = defaults.BatchMaxSize
	}
	if cfg.BatchMaxBytes <= 0 {
		cfg.BatchMaxBytes = defaults.BatchMaxBytes
	}
	rows, err := db.Query(`SELECT id, message_id, session_id, role, content,
  COALESCE(tool_metadata, ''), created_at, COALESCE(origin, ''), quarantined_at,
  COALESCE(quarantine_reason, ''), COALESCE(successor_session_id, '')
  FROM message_outbox WHERE quarantined_at IS NOT NULL AND id > ? ORDER BY id LIMIT ?`, after, cfg.BatchMaxSize+1)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	pageBytes := 0
	for rows.Next() {
		var msg QuarantinedMessage
		if err := rows.Scan(&msg.Sequence, &msg.MessageID, &msg.SessionID, &msg.Role, &msg.Content,
			&msg.ToolMetadata, &msg.Timestamp, &msg.Origin, &msg.QuarantinedAt, &msg.Reason, &msg.SuccessorSessionID); err != nil {
			return page, err
		}
		encoded, err := json.Marshal(msg)
		if err != nil {
			return page, err
		}
		if len(page.Messages) == cfg.BatchMaxSize || (len(page.Messages) > 0 && pageBytes+len(encoded) > cfg.BatchMaxBytes) {
			page.HasMore = true
			break
		}
		pageBytes += len(encoded)
		page.Messages = append(page.Messages, msg)
		page.NextAfter = msg.Sequence
	}
	return page, rows.Err()
}

// LogRetainedMessages makes the retention boundary explicit before an owner
// shuts down a reporter. SQLite survives workspace recycling and agent restart,
// but cannot survive destruction of its node disk; export before that boundary.
func (r *Reporter) LogRetainedMessages(reason string) {
	if r == nil {
		return
	}
	r.mu.Lock()
	workspaceID := r.workspaceID
	r.mu.Unlock()
	rows, err := r.db.Query(`SELECT session_id, COALESCE(successor_session_id,''), COUNT(*) FROM message_outbox WHERE quarantined_at IS NOT NULL GROUP BY session_id, successor_session_id`)
	if err != nil {
		slog.Error("messagereport: cannot inspect retained quarantine", "workspaceId", workspaceID, "error", err)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var oldID, newID string
		var count int
		if err := rows.Scan(&oldID, &newID, &count); err != nil {
			slog.Error("messagereport: read retained quarantine", "error", err)
			return
		}
		slog.Error("messagereport: undelivered originals retained on node disk; node destruction will lose these rows unless exported", "workspaceId", workspaceID, "oldSessionId", oldID, "newSessionId", newID, "rowCount", count, "reason", reason)
	}
}
