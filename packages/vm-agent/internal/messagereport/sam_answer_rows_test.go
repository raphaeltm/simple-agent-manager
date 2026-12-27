package messagereport

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// rowFallbackControlPlane refuses every multi-row batch with SAM's 400, which
// sends the reporter down the per-row fallback. While intermediary is set, a
// single-row request for any ID in blocked gets that answer; otherwise the row
// is persisted.
type rowFallbackControlPlane struct {
	t            *testing.T
	mu           sync.Mutex
	intermediary func(w http.ResponseWriter)
	blocked      map[string]bool
	rejected     map[string]bool // single rows SAM refuses with its 400
	seen         map[string]int  // requests that carried each message ID
	requests     atomic.Int32
	persisted    []string
}

func (cp *rowFallbackControlPlane) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ids := requestMessageIDs(cp.t, r)
	cp.requests.Add(1)
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if cp.seen == nil {
		cp.seen = map[string]int{}
	}
	for _, id := range ids {
		cp.seen[id]++
	}
	if len(ids) > 1 {
		writeSAMRefusal(w, http.StatusBadRequest, "Invalid message batch")
		return
	}
	if cp.rejected[ids[0]] {
		writeSAMRefusal(w, http.StatusBadRequest, "Invalid message")
		return
	}
	if cp.intermediary != nil && cp.blocked[ids[0]] {
		cp.intermediary(w)
		return
	}
	cp.persisted = append(cp.persisted, ids...)
	writePersistedCount(w, len(ids))
}

func (cp *rowFallbackControlPlane) clearIntermediary() {
	cp.mu.Lock()
	defer cp.mu.Unlock()
	cp.intermediary = nil
}

func (cp *rowFallbackControlPlane) persistedIDs() string {
	cp.mu.Lock()
	defer cp.mu.Unlock()
	return strings.Join(cp.persisted, ",")
}

func newRowFallbackReporter(t *testing.T, cp *rowFallbackControlPlane) (*Reporter, func() int) {
	t.Helper()
	cp.t = t
	server := httptest.NewServer(cp)
	t.Cleanup(server.Close)
	db := openTestDB(t)
	cfg := testConfig(server.URL, "ws-1")
	cfg.BatchMaxWait = time.Hour // every flush below is driven by the test
	cfg.RetryInitial = 2 * time.Millisecond
	cfg.RetryMax = 10 * time.Millisecond
	cfg.RetryMaxElapsed = 100 * time.Millisecond
	r, err := New(db, cfg)
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	t.Cleanup(r.Shutdown)
	r.SetToken("test-token")
	return r, func() int { return quarantinedCount(t, db) }
}

// When SAM refuses a batch and the reporter sends its rows one at a time, a row
// that gets an answer which is not SAM's must not drop the row, pause the
// credential or stop delivery. The batch is retried with back-off within the
// same flush, and delivered once SAM answers. Driven through the real flush.
func TestDelivery_RowFallbackAnswerNotFromSAMKeepsRowsAndRetries(t *testing.T) {
	for _, blocked := range []struct {
		name string
		ids  []string
	}{
		{"every row", []string{"m1", "m2"}},
		{"second row after the first persisted", []string{"m2"}},
	} {
		for _, answer := range messageIntermediaryAnswers() {
			t.Run(blocked.name+"/"+answer.name, func(t *testing.T) {
				t.Parallel()
				cp := &rowFallbackControlPlane{intermediary: answer.write, blocked: map[string]bool{}}
				for _, id := range blocked.ids {
					cp.blocked[id] = true
				}
				r, quarantined := newRowFallbackReporter(t, cp)
				enqueueAssistant(t, r, "m1", "m2")

				r.flush()
				// One pass is a batch request plus at most two row requests.
				// Anything more means the batch was retried within the flush.
				if got := cp.requests.Load(); got <= 3 {
					t.Fatalf("requests = %d, want the batch retried with back-off", got)
				}
				_, _, limitReached, terminal := r.senderState()
				if r.awaitingCredential("test-token") || limitReached || terminal {
					t.Fatalf("delivery stopped: credential=%v limit=%v terminal=%v",
						r.awaitingCredential("test-token"), limitReached, terminal)
				}
				if quarantined() != 0 {
					t.Fatal("rows were quarantined on an answer that is not SAM's")
				}
				if strings.Contains(cp.persistedIDs(), "m2") {
					t.Fatal("the blocked row was persisted while the intermediary answered")
				}

				// The intermediary goes away; the next flush delivers the rows.
				cp.clearIntermediary()
				r.flush()
				if got := cp.persistedIDs(); !strings.HasSuffix(got, "m1,m2") {
					t.Fatalf("persisted = %q, want m1 and m2 delivered", got)
				}
				var left int
				if err := r.db.QueryRow("SELECT COUNT(*) FROM message_outbox").Scan(&left); err != nil {
					t.Fatal(err)
				}
				if left != 0 {
					t.Fatalf("outbox rows = %d after delivery, want 0", left)
				}
			})
		}
	}
}

// SAM's own refusal of a single row still takes its scoped stop on the per-row
// path: the control for the test above.
func TestDelivery_RowFallbackSAMRefusalKeepsItsScopedStop(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		check  func(t *testing.T, r *Reporter)
	}{
		{"401 holds rows on the rejected token", http.StatusUnauthorized, func(t *testing.T, r *Reporter) {
			if !r.awaitingCredential("test-token") {
				t.Fatal("SAM's 401 on a row did not pause the credential")
			}
		}},
		{"403 ends persistence", http.StatusForbidden, func(t *testing.T, r *Reporter) {
			if !r.terminalPersistenceStopped() {
				t.Fatal("SAM's 403 on a row did not end persistence")
			}
		}},
		{"410 ends persistence", http.StatusGone, func(t *testing.T, r *Reporter) {
			if !r.terminalPersistenceStopped() {
				t.Fatal("SAM's 410 on a row did not end persistence")
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			status := tc.status
			cp := &rowFallbackControlPlane{
				intermediary: func(w http.ResponseWriter) { writeSAMRefusal(w, status, "refused") },
				blocked:      map[string]bool{"m1": true, "m2": true},
			}
			r, _ := newRowFallbackReporter(t, cp)
			enqueueAssistant(t, r, "m1", "m2")
			r.flush()
			tc.check(t, r)
			if got := cp.requests.Load(); got != 2 {
				t.Fatalf("requests = %d, want the batch and one row: SAM refused", got)
			}
		})
	}
}

// The diagnostics limit only bounds what is kept for logs. It must not hide
// SAM's refusal when SAM's body is longer than that limit.
func TestDelivery_SmallDiagnosticsLimitStillRecognisesSAM(t *testing.T) {
	cp := &answerThenPersist{
		answer:   func(w http.ResponseWriter) { writeSAMRefusal(w, http.StatusForbidden, "Workspace is not running") },
		answered: 1 << 30,
	}
	cp.t = t
	server := httptest.NewServer(cp)
	t.Cleanup(server.Close)
	cfg := testConfig(server.URL, "ws-1")
	cfg.BatchMaxWait = time.Hour
	cfg.ResponseMaxBytes = 8
	r, err := New(openTestDB(t), cfg)
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	t.Cleanup(r.Shutdown)
	r.SetToken("test-token")
	enqueueAssistant(t, r, "m1")
	r.flush()
	if !r.terminalPersistenceStopped() {
		t.Fatal("SAM's 403 was not recognised under a small diagnostics limit")
	}
	if got := cp.requests.Load(); got != 1 {
		t.Fatalf("requests = %d, want one: SAM refused", got)
	}
}

// A row SAM rejected during the per-row fallback is deleted. When a later row
// then gets an answer that is not SAM's, the retry must carry only the rows
// still queued, never the rejected one again.
func TestDelivery_RowFallbackRetryDoesNotResendRejectedRow(t *testing.T) {
	cp := &rowFallbackControlPlane{
		intermediary: (intermediaryAnswer{"HTML 403", http.StatusForbidden, "text/html", "<html>blocked</html>"}).write,
		blocked:      map[string]bool{"m2": true},
		rejected:     map[string]bool{"m1": true},
	}
	r, quarantined := newRowFallbackReporter(t, cp)
	enqueueAssistant(t, r, "m1", "m2")

	r.flush()
	cp.mu.Lock()
	m1, m2 := cp.seen["m1"], cp.seen["m2"]
	cp.mu.Unlock()
	if m1 != 2 {
		t.Fatalf("m1 was sent in %d requests, want 2 (the batch and its own row): a rejected row was resent", m1)
	}
	if m2 < 3 {
		t.Fatalf("m2 was sent in %d requests, want retries with back-off", m2)
	}
	if quarantined() != 0 {
		t.Fatal("rows were quarantined on an answer that is not SAM's")
	}

	cp.clearIntermediary()
	r.flush()
	if got := cp.persistedIDs(); got != "m2" {
		t.Fatalf("persisted = %q, want only m2", got)
	}
	var left int
	if err := r.db.QueryRow("SELECT COUNT(*) FROM message_outbox").Scan(&left); err != nil {
		t.Fatal(err)
	}
	if left != 0 {
		t.Fatalf("outbox rows = %d after delivery, want 0", left)
	}
}

// The diagnostics limit must not change how SAM's 400 is routed: a session
// mismatch still closes the session (rows kept in quarantine), it does not
// drop the row as an ordinary rejection.
func TestDelivery_SmallDiagnosticsLimitKeepsSessionMismatchRouting(t *testing.T) {
	cp := &answerThenPersist{
		answer: func(w http.ResponseWriter) {
			writeSAMRefusal(w, http.StatusBadRequest, "Session mismatch: workspace linked to session sess-other")
		},
		answered: 1 << 30,
	}
	cp.t = t
	server := httptest.NewServer(cp)
	t.Cleanup(server.Close)
	db := openTestDB(t)
	cfg := testConfig(server.URL, "ws-1")
	cfg.BatchMaxWait = time.Hour
	cfg.ResponseMaxBytes = 8
	r, err := New(db, cfg)
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	t.Cleanup(r.Shutdown)
	r.SetToken("test-token")
	enqueueAssistant(t, r, "m1")
	r.flush()
	if got := quarantinedCount(t, db); got != 1 {
		t.Fatalf("quarantined rows = %d, want the row kept: SAM's session mismatch was routed as a rejection", got)
	}
}
