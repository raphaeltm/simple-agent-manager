package messagereport

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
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
				if status == 400 {
					writeSAMRefusal(w, status, "Session mismatch: workspace linked to another session")
					return
				}
				w.WriteHeader(status)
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
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		writeSAMRefusal(w, http.StatusUnauthorized, "Invalid or expired callback token")
	}))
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

func TestSetSessionID_InterruptsStalledIndividualRowFallback(t *testing.T) {
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var body struct {
			Messages []apiMessage `json:"messages"`
		}
		json.NewDecoder(req.Body).Decode(&body)
		if len(body.Messages) > 1 {
			writeSAMRefusal(w, http.StatusBadRequest, "Payload exceeds 262144 byte limit")
			return
		}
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
	cfg.BatchMaxWait = time.Hour
	cfg.SessionDrainTimeout = 20 * time.Millisecond
	r, err := New(openTestDB(t), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Shutdown()
	r.SetToken("token")
	for _, id := range []string{"one", "two"} {
		enqueue(t, r, Message{MessageID: id, Role: "assistant", Content: "keep"})
	}
	flushed := make(chan struct{})
	go func() { r.flush(); close(flushed) }()
	<-entered
	switched := make(chan error, 1)
	go func() { switched <- r.SetSessionID("sess-2") }()
	select {
	case err := <-switched:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		close(release)
		t.Fatal("handoff did not cancel single-row fallback")
	}
	close(release)
	<-flushed
	page, err := r.ExportQuarantine(0)
	if err != nil || len(page.Messages) != 2 {
		t.Fatalf("fallback originals lost: %+v %v", page, err)
	}
}

func TestSessionSwitchRejectionStopsCredentialAndResourceRetries(t *testing.T) {
	for _, status := range []int{401, 403, 404, 410} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			var requests atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				requests.Add(1)
				writeSAMRefusal(w, status, "rejected")
			}))
			defer server.Close()
			_, r := productionShapedReporter(t, server.URL)
			enqueue(t, r, Message{MessageID: "old-rejected", Role: "assistant", Content: "keep"})
			err := r.SetSessionID("sess-2")
			if status != 401 && err == nil {
				t.Fatal("terminal workspace allowed new session")
			}
			if status == 401 && err != nil {
				t.Fatal(err)
			}
			if status != 401 {
				if err := r.SetSessionID("sess-2"); err == nil {
					t.Fatal("terminal switch retry was accepted")
				}
				if r.CurrentSessionID() != "sess-1" {
					t.Fatal("terminal retry changed identity")
				}
			}
			enqueue(t, r, Message{MessageID: "new-rejected", Role: "assistant", Content: "new"})
			r.flush()
			if requests.Load() != 1 {
				t.Fatalf("reused rejected credential/resource: %d", requests.Load())
			}
			page, err := r.ExportQuarantine(0)
			if err != nil || len(page.Messages) != 1 {
				t.Fatalf("rejected original lost: %+v %v", page, err)
			}
		})
	}
}

func TestQuarantineExportPagesAndSurvivesRefusedStartup(t *testing.T) {
	db := openTestDB(t)
	cfg := testConfig("http://unused", "ws-1")
	cfg.BatchMaxWait = time.Hour
	cfg.QuarantineMaxSize = 1
	cfg.BatchMaxSize = 1
	r, err := New(db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	enqueue(t, r, Message{MessageID: "original-a", Role: "assistant", Content: "first"})
	if err := r.SetSessionID("sess-2"); err != nil {
		t.Fatal(err)
	}
	enqueue(t, r, Message{MessageID: "original-b", Role: "tool", Content: "second"})
	r.Shutdown()
	cfg.SessionID = "sess-3"
	if bad, err := New(db, cfg); err == nil {
		bad.Shutdown()
		t.Fatal("over-capacity startup accepted")
	}
	page, err := ExportQuarantineDatabase(db, cfg, 0, true)
	if err != nil || len(page.Messages) != 1 || !page.HasMore || page.Messages[0].MessageID != "original-a" {
		t.Fatalf("first export page: %+v %v", page, err)
	}
	next, err := ExportQuarantineDatabase(db, cfg, page.NextAfter, true)
	if err != nil || len(next.Messages) != 1 || next.HasMore || next.Messages[0].MessageID != "original-b" || next.Messages[0].Reason != "preservation_pending" {
		t.Fatalf("pending original not recoverable: %+v %v", next, err)
	}
}

func TestLateProducerQuarantineCapacityRefusesAndLogsLossCount(t *testing.T) {
	db := openTestDB(t)
	cfg := testConfig("http://unused", "ws-1")
	cfg.BatchMaxWait = time.Hour
	cfg.QuarantineMaxSize = 1
	r, err := New(db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Shutdown()
	enqueue(t, r, Message{MessageID: "retained", Role: "assistant", Content: "original"})
	if err := r.SetSessionID("sess-2"); err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&output, nil)))
	defer slog.SetDefault(previous)
	late := Message{MessageID: "late-refused", Role: "assistant", Content: "late original"}
	if err := r.EnqueueForSession(late, "sess-1"); err == nil {
		t.Fatal("late producer exceeded quarantine bound")
	}
	for _, field := range []string{`"workspaceId":"ws-1"`, `"oldSessionId":"sess-1"`, `"newSessionId":"sess-2"`, `"rowCount":1`, `"action":"rejected"`} {
		if !strings.Contains(output.String(), field) {
			t.Fatalf("missing loss diagnostic %s: %s", field, output.String())
		}
	}
	page, err := r.ExportQuarantine(0)
	if err != nil || len(page.Messages) != 1 || page.Messages[0].Content != "original" {
		t.Fatalf("capacity refusal changed retained original: %+v %v", page, err)
	}
	r.cfg.QuarantineMaxSize = 2
	if err := r.EnqueueForSession(late, "sess-1"); err != nil {
		t.Fatal(err)
	}
	page, err = r.ExportQuarantine(0)
	if err != nil || len(page.Messages) != 2 || page.Messages[1].Content != "late original" {
		t.Fatalf("raised-cap control: %+v %v", page, err)
	}
}

func TestCallbackRejectionQuarantineCapacityRetainsOriginals(t *testing.T) {
	for _, status := range []int{400, 204} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			var requests atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				requests.Add(1)
				if status == 400 {
					writeSAMRefusal(w, status, "Session mismatch: workspace linked to another session")
					return
				}
				w.WriteHeader(status)
			}))
			defer server.Close()
			db := openTestDB(t)
			cfg := testConfig(server.URL, "ws-1")
			cfg.BatchMaxWait = time.Hour
			cfg.QuarantineMaxSize = 1
			r, err := New(db, cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer r.Shutdown()
			enqueue(t, r, Message{MessageID: "older", Role: "assistant", Content: "older original"})
			if err := r.SetSessionID("sess-2"); err != nil {
				t.Fatal(err)
			}
			enqueue(t, r, Message{MessageID: "rejected", Role: "assistant", Content: "rejected original"})
			r.SetToken("token")
			r.flush()
			var pending int
			if err := db.QueryRow("SELECT COUNT(*) FROM message_outbox WHERE quarantined_at IS NULL AND message_id = 'rejected' AND content = 'rejected original'").Scan(&pending); err != nil || pending != 1 {
				t.Fatalf("refusal lost original: pending=%d error=%v", pending, err)
			}
			page, err := r.ExportQuarantine(0)
			if err != nil || len(page.Messages) != 2 || page.Messages[1].Reason != "preservation_pending" {
				t.Fatalf("blocked originals unavailable for recovery: %+v %v", page, err)
			}
			r.flush()
			if requests.Load() != 1 {
				t.Fatalf("full quarantine retried permanently rejected session %d times", requests.Load())
			}
			r.cfg.QuarantineMaxSize = 2
			r.flush()
			page, err = r.ExportQuarantine(0)
			if err != nil || len(page.Messages) != 2 || page.Messages[1].Content != "rejected original" {
				t.Fatalf("raised callback cap did not retain original: %+v %v", page, err)
			}
		})
	}
}
