package messagereport

import "fmt"

// BindProducer durably records the first chat identity of an agent tab. A tab
// reattached after restart must retain that binding even if its warm workspace
// now names another conversation. The caller supplies a server-resolved chat,
// never the ACP adapter's unrelated session identifier.
func (r *Reporter) BindProducer(producerID, chatSessionID string) (string, error) {
	if r == nil || producerID == "" || chatSessionID == "" {
		return "", fmt.Errorf("messagereport: producer and chat identities required")
	}
	if _, err := r.db.Exec(`INSERT OR IGNORE INTO message_producer_sessions(producer_id,session_id) VALUES (?,?)`, producerID, chatSessionID); err != nil {
		return "", err
	}
	var bound string
	err := r.db.QueryRow(`SELECT session_id FROM message_producer_sessions WHERE producer_id = ?`, producerID).Scan(&bound)
	return bound, err
}

func (r *Reporter) CurrentSessionID() string {
	if r == nil {
		return ""
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.sessionID
}
