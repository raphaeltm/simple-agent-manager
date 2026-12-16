package messagereport

import (
	"database/sql"
	"strconv"
	"strings"
	"testing"
)

func BenchmarkOversizedToolOutput(b *testing.B) {
	cfg := DefaultConfig()
	limits := transportLimits{contentBytes: cfg.MaxMessageContentBytes, requestBytes: cfg.BatchMaxBytes}
	msg := Message{
		MessageID: "message", Role: "tool",
		Content:      strings.Repeat("output\n", 20000),
		ToolMetadata: `{"toolCallId":"call","rawOutput":"` + strings.Repeat("x", limits.requestBytes) + `"}`,
	}
	fitted := fitForTransport(msg, limits)
	if requestBytes(fitted) > limits.requestBytes || !strings.Contains(fitted.ToolMetadata, `"toolCallId":"call"`) || !strings.HasSuffix(fitted.Content, truncationMarker) {
		b.Fatal("expected a bounded payload retaining tool identity and a truncation notice")
	}
	for b.Loop() {
		fitForTransport(msg, limits)
	}
}

func BenchmarkSQLiteOutboxBatch(b *testing.B) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { db.Close() })
	db.SetMaxOpenConns(1)
	if err := migrateOutbox(db); err != nil {
		b.Fatal(err)
	}
	// No background sender. Each iteration enqueues, reads and retires one batch.
	r := &Reporter{db: db, cfg: DefaultConfig(), sessionID: "chat"}
	messages := make([]Message, r.cfg.BatchMaxSize)
	for i := range messages {
		messages[i] = Message{MessageID: strconv.Itoa(i), Role: "assistant", Content: "next chunk"}
	}
	for b.Loop() {
		for _, msg := range messages {
			if err := r.Enqueue(msg); err != nil {
				b.Fatal(err)
			}
		}
		batch, err := r.readBatch()
		if err != nil || len(batch) != len(messages) {
			b.Fatalf("read %d messages, want %d: %v", len(batch), len(messages), err)
		}
		r.deleteBatch(batch)
	}
	if batch, err := r.readBatch(); err != nil || len(batch) != 0 {
		b.Fatalf("outbox did not drain: %v", err)
	}
}
