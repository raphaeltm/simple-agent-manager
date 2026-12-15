package messagereport

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestSetSessionID_DrainsBeforeCallbackIdentityChanges(t *testing.T) {
	cp, server := newFakeControlPlane(t, "sess-1")
	db, r := productionShapedReporter(t, server.URL)
	r.cfg.BatchMaxSize = 2
	for i := 0; i < 5; i++ {
		enqueue(t, r, Message{MessageID: fmt.Sprint(i), Role: "assistant", Content: "original"})
	}
	if err := r.SetSessionID("sess-2"); err != nil {
		t.Fatal(err)
	}
	cp.link("sess-2")
	enqueue(t, r, Message{MessageID: "new", Role: "assistant", Content: "new session"})
	r.flush()
	got := cp.seen()
	if got.persistedIDs() != "0,1,2,3,4,new" {
		t.Fatalf("lost messages: %s", got.persistedIDs())
	}
	for _, msg := range got.persisted {
		want := "sess-1"
		if msg.MessageID == "new" {
			want = "sess-2"
		}
		if msg.SessionID != want {
			t.Fatalf("wrong attribution: %+v", msg)
		}
	}
	var count int
	if err := db.QueryRow("SELECT COUNT(*) FROM message_outbox").Scan(&count); err != nil || count != 0 {
		t.Fatalf("outbox count=%d error=%v", count, err)
	}
}

func TestSetSessionID_StalledControlPlanePreservesOriginalsAcrossRestart(t *testing.T) {
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		select {
		case entered <- struct{}{}:
		default:
		}
		select {
		case <-release:
			w.WriteHeader(503)
		case <-req.Context().Done():
		}
	}))
	defer server.Close()
	db := openTestDB(t)
	cfg := testConfig(server.URL, "ws-1")
	cfg.BatchMaxWait = time.Hour
	cfg.SessionDrainTimeout = 40 * time.Millisecond
	r, err := New(db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	r.SetToken("token")
	enqueue(t, r, Message{MessageID: "old", Role: "tool", Content: "original bytes", ToolMetadata: `{"tool":"read"}`, Origin: "system"})
	done := make(chan error, 1)
	go func() { done <- r.SetSessionID("sess-2") }()
	<-entered
	late := make(chan error, 1)
	go func() {
		late <- r.EnqueueForSession(Message{MessageID: "late", Role: "assistant", Content: "old host"}, "sess-1")
	}()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if err := <-late; err != nil {
		t.Fatal(err)
	}
	close(release)
	enqueue(t, r, Message{MessageID: "new", Role: "assistant", Content: "new"})
	r.Shutdown()
	cfg.SessionID = "sess-2"
	restarted, err := New(db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Shutdown()
	page, err := restarted.ExportQuarantine(0)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Messages) != 2 {
		t.Fatalf("originals lost: %+v", page)
	}
	original := page.Messages[0]
	if original.SessionID != "sess-1" || original.Content != "original bytes" || original.ToolMetadata != `{"tool":"read"}` || original.Origin != "system" || original.Sequence != 1 {
		t.Fatalf("original modified: %+v", original)
	}
	if page.Messages[1].SessionID != "sess-1" {
		t.Fatalf("late host relabeled: %+v", page.Messages[1])
	}
	batch, err := restarted.readBatch()
	if err != nil || len(batch) != 1 || batch[0].sessionID != "sess-2" {
		t.Fatalf("new session blocked: %+v %v", batch, err)
	}
}

func TestSetSessionID_QuarantineBoundRefusesSwitchWithoutDeleting(t *testing.T) {
	db := openTestDB(t)
	cfg := testConfig("http://unused", "ws-1")
	cfg.BatchMaxWait = time.Hour
	cfg.QuarantineMaxSize = 1
	r, err := New(db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Shutdown()
	enqueue(t, r, Message{MessageID: "a", Role: "assistant", Content: "a"})
	enqueue(t, r, Message{MessageID: "b", Role: "assistant", Content: "b"})
	if err := r.SetSessionID("sess-2"); err == nil {
		t.Fatal("over-capacity switch accepted")
	}
	if r.sessionID != "sess-1" {
		t.Fatal("identity changed despite refused preservation")
	}
	var count int
	db.QueryRow("SELECT COUNT(*) FROM message_outbox").Scan(&count)
	if count != 2 {
		t.Fatalf("lost originals: %d", count)
	}
	// A raised-cap control proves refusal comes from the configurable bound.
	r.cfg.QuarantineMaxSize = 2
	if err := r.SetSessionID("sess-2"); err != nil {
		t.Fatal(err)
	}
	page, err := r.ExportQuarantine(0)
	if err != nil || len(page.Messages) != 2 {
		t.Fatalf("quarantine: %+v %v", page, err)
	}
}

func TestSessionRejectionQuarantinesWithoutDeletingAndRestartDoesNotSendOldRows(t *testing.T) {
	for _, status := range []int{400, 204} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			var requests atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				requests.Add(1)
				w.WriteHeader(status)
				if status == 400 {
					json.NewEncoder(w).Encode(map[string]string{"message": "Session mismatch"})
				}
			}))
			defer server.Close()
			db, r := productionShapedReporter(t, server.URL)
			enqueue(t, r, Message{MessageID: "rejected", Role: "assistant", Content: "keep"})
			r.flush()
			r.flush()
			page, err := r.ExportQuarantine(0)
			if err != nil || len(page.Messages) != 1 {
				t.Fatalf("rejection deleted original: %+v %v", page, err)
			}
			if requests.Load() != 1 {
				t.Fatalf("quarantine retried %d times", requests.Load())
			}
			// Simulate the restart gap: disk contains an unflushed previous-session row.
			db.Exec(`INSERT INTO message_outbox(message_id,session_id,role,content,created_at) VALUES ('restart-old','sess-0','assistant','keep','2026-01-01')`)
			cfg := r.cfg
			cfg.SessionID = "sess-2"
			restarted, err := New(db, cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer restarted.Shutdown()
			restarted.SetToken("token")
			restarted.flush()
			if requests.Load() != 1 {
				t.Fatal("startup sent old rows with a new callback identity")
			}
			page, err = restarted.ExportQuarantine(0)
			if err != nil || len(page.Messages) != 2 {
				t.Fatalf("startup originals lost: %+v %v", page, err)
			}
		})
	}
}

func TestSetSessionID_InterruptsAlreadyRunningBackgroundFlush(t *testing.T) {
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		select {
		case entered <- struct{}{}:
		default:
		}
		select {
		case <-release:
			w.WriteHeader(503)
		case <-req.Context().Done():
		}
	}))
	defer server.Close()
	cfg := testConfig(server.URL, "ws-1")
	cfg.BatchMaxWait = time.Millisecond
	cfg.RetryMaxElapsed = time.Minute
	cfg.SessionDrainTimeout = 30 * time.Millisecond
	r, err := New(openTestDB(t), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Shutdown()
	r.SetToken("token")
	enqueue(t, r, Message{MessageID: "old-inflight", Role: "assistant", Content: "keep"})
	<-entered // the real timer owns flushMu and has an outstanding HTTP request
	done := make(chan error, 1)
	go func() { done <- r.SetSessionID("sess-2") }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		close(release)
		t.Fatal("handoff waited behind normal retry budget")
	}
	close(release)
	page, err := r.ExportQuarantine(0)
	if err != nil || len(page.Messages) != 1 {
		t.Fatalf("in-flight original lost: %+v %v", page, err)
	}
}

func TestSetSessionID_DoesNotReuseRejectedCredential(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { requests.Add(1); w.WriteHeader(401) }))
	defer server.Close()
	_, r := productionShapedReporter(t, server.URL)
	enqueue(t, r, Message{MessageID: "old-unauthorized", Role: "assistant", Content: "keep"})
	r.flush()
	if requests.Load() != 1 {
		t.Fatal("credential rejection was not exercised")
	}
	if err := r.SetSessionID("sess-2"); err != nil {
		t.Fatal(err)
	}
	if requests.Load() != 1 {
		t.Fatal("handoff retried rejected credential")
	}
	page, err := r.ExportQuarantine(0)
	if err != nil || len(page.Messages) != 1 {
		t.Fatalf("held original lost: %+v %v", page, err)
	}
}
