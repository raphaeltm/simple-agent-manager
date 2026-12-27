package messagereport

import (
	"database/sql"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// intermediaryAnswer is a refusal-looking answer SAM never gives.
type intermediaryAnswer struct {
	name        string
	status      int
	contentType string
	body        string
}

func (a intermediaryAnswer) write(w http.ResponseWriter) {
	if a.contentType != "" {
		w.Header().Set("Content-Type", a.contentType)
	}
	w.WriteHeader(a.status)
	_, _ = w.Write([]byte(a.body))
}

func messageIntermediaryAnswers() []intermediaryAnswer {
	samPrefix := `{"error":"UNAUTHORIZED","message":"Invalid or expired callback token"}`
	return []intermediaryAnswer{
		{"HTML 403", http.StatusForbidden, "text/html; charset=utf-8", "<html>browser verification</html>"},
		{"unrelated JSON 403", http.StatusForbidden, "application/json", `{"error":"edge_policy","message":"blocked"}`},
		{"empty 401", http.StatusUnauthorized, "", ""},
		{"HTML 404", http.StatusNotFound, "text/html", "<html>not here</html>"},
		{"empty 410", http.StatusGone, "", ""},
		{"HTML 400", http.StatusBadRequest, "text/html", "<html>bad request</html>"},
		{"limit code as text", http.StatusConflict, "text/plain", "SESSION_MESSAGE_LIMIT_EXCEEDED"},
		{"session mismatch as text", http.StatusBadRequest, "text/plain", "Session mismatch"},
		{"SAM code without message", http.StatusForbidden, "application/json", `{"error":"FORBIDDEN"}`},
		{"SAM body as HTML", http.StatusForbidden, "text/html", `{"error":"FORBIDDEN","message":"Forbidden"}`},
		{"code of another status", http.StatusBadRequest, "application/json", `{"error":"FORBIDDEN","message":"Forbidden"}`},
		{"oversized valid prefix", http.StatusUnauthorized, "application/json", samPrefix + strings.Repeat(" ", samAnswerReadMaxBytes) + "suffix"},
	}
}

// answerThenPersist answers the first `answered` requests with answer, then
// persists every batch like SAM.
type answerThenPersist struct {
	t         *testing.T
	mu        sync.Mutex
	answer    func(w http.ResponseWriter)
	answered  int
	requests  atomic.Int32
	persisted []string
}

func (cp *answerThenPersist) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ids := requestMessageIDs(cp.t, r)
	n := int(cp.requests.Add(1))
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if n <= cp.answered {
		cp.answer(w)
		return
	}
	cp.persisted = append(cp.persisted, ids...)
	writePersistedCount(w, len(ids))
}

func (cp *answerThenPersist) persistedIDs() string {
	cp.mu.Lock()
	defer cp.mu.Unlock()
	return strings.Join(cp.persisted, ",")
}

func newAnswerReporter(t *testing.T, cp *answerThenPersist) (*sql.DB, *Reporter) {
	t.Helper()
	cp.t = t
	server := httptest.NewServer(cp)
	t.Cleanup(server.Close)
	db := openTestDB(t)
	cfg := testConfig(server.URL, "ws-1")
	cfg.BatchMaxWait = time.Hour // every flush below is driven by the test
	// A short budget keeps several back-off retries per flush without spending
	// real time on each intermediary case.
	cfg.RetryInitial = 2 * time.Millisecond
	cfg.RetryMax = 10 * time.Millisecond
	cfg.RetryMaxElapsed = 100 * time.Millisecond
	r, err := New(db, cfg)
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	t.Cleanup(r.Shutdown)
	r.SetToken("test-token")
	return db, r
}

func quarantinedCount(t *testing.T, db *sql.DB) int {
	t.Helper()
	var n int
	if err := db.QueryRow("SELECT COUNT(*) FROM message_outbox WHERE quarantined_at IS NOT NULL").Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// An answer that is not SAM's must not reject the credential, drop rows, stop
// persistence or close the session: the batch is retried with back-off and
// delivered once SAM answers. Driven through the real flush.
func TestDelivery_AnswerNotFromSAMKeepsRowsAndRetries(t *testing.T) {
	for _, answer := range messageIntermediaryAnswers() {
		t.Run(answer.name, func(t *testing.T) {
			t.Parallel()
			cp := &answerThenPersist{answer: answer.write, answered: 1 << 30}
			db, r := newAnswerReporter(t, cp)
			enqueueAssistant(t, r, "m1", "m2")

			r.flush() // the retry budget runs out while the intermediary answers
			if got := cp.requests.Load(); got < 2 {
				t.Fatalf("requests = %d, want retries with back-off", got)
			}
			assertOutboxCount(t, db, 2, "rows after an answer that is not SAM's")
			if quarantinedCount(t, db) != 0 {
				t.Fatal("rows were quarantined on an answer that is not SAM's")
			}
			_, _, limitReached, terminal := r.senderState()
			if r.awaitingCredential("test-token") || limitReached || terminal {
				t.Fatalf("delivery stopped: credential=%v limit=%v terminal=%v",
					r.awaitingCredential("test-token"), limitReached, terminal)
			}

			// The intermediary goes away; the next flush delivers both rows.
			cp.mu.Lock()
			cp.answered = 0
			cp.mu.Unlock()
			r.flush()
			assertOutboxCount(t, db, 0, "rows after SAM answers")
			if got := cp.persistedIDs(); got != "m1,m2" {
				t.Fatalf("persisted = %q, want m1,m2", got)
			}
		})
	}
}

// SAM's own refusals keep their scoped stop. The control for the test above:
// the same reporter and flush, SAM's answer.
func TestDelivery_SAMRefusalKeepsItsScopedStop(t *testing.T) {
	for _, tc := range []struct {
		name    string
		status  int
		message string
		check   func(t *testing.T, db *sql.DB, r *Reporter, cp *answerThenPersist)
	}{
		{"401 holds rows on the rejected token", http.StatusUnauthorized, "Invalid or expired callback token",
			func(t *testing.T, db *sql.DB, r *Reporter, cp *answerThenPersist) {
				if !r.awaitingCredential("test-token") {
					t.Fatal("SAM's 401 did not pause the credential")
				}
				assertOutboxCount(t, db, 2, "rows held for a new token")
				before := cp.requests.Load()
				r.flush()
				if cp.requests.Load() != before {
					t.Fatal("the rejected token was presented again")
				}
			}},
		{"403 ends persistence", http.StatusForbidden, "Insufficient token scope", assertTerminal},
		{"404 ends persistence", http.StatusNotFound, "Workspace not found", assertTerminal},
		{"410 ends persistence", http.StatusGone, "Workspace is deleted", assertTerminal},
		{"409 session limit", http.StatusConflict, "Session message limit reached",
			func(t *testing.T, db *sql.DB, r *Reporter, cp *answerThenPersist) {
				if _, _, limitReached, _ := r.senderState(); !limitReached {
					t.Fatal("SAM's session limit was not recorded")
				}
			}},
		{"400 drops only the refused rows", http.StatusBadRequest, "Invalid role",
			func(t *testing.T, db *sql.DB, r *Reporter, cp *answerThenPersist) {
				assertOutboxCount(t, db, 0, "rows SAM refused one by one")
				if got := cp.requests.Load(); got != 3 {
					t.Fatalf("requests = %d, want the batch then each row", got)
				}
			}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status, message := tc.status, tc.message
			cp := &answerThenPersist{answer: func(w http.ResponseWriter) { writeSAMRefusal(w, status, message) }, answered: 1 << 30}
			db, r := newAnswerReporter(t, cp)
			enqueueAssistant(t, r, "m1", "m2")
			r.flush()
			tc.check(t, db, r, cp)
		})
	}
}

func assertTerminal(t *testing.T, db *sql.DB, r *Reporter, cp *answerThenPersist) {
	t.Helper()
	if !r.terminalPersistenceStopped() {
		t.Fatal("SAM's terminal refusal did not end persistence")
	}
	if got := cp.requests.Load(); got != 1 {
		t.Fatalf("requests = %d, want one: SAM refused", got)
	}
}

// A session switch drains the outbox with one bounded attempt. An answer that
// is not SAM's must neither pause the credential nor refuse the switch; the
// rows are kept in quarantine, as for any failed drain, and the new session's
// messages are delivered.
func TestSessionSwitch_AnswerNotFromSAMDoesNotStopDelivery(t *testing.T) {
	for _, answer := range messageIntermediaryAnswers() {
		t.Run(answer.name, func(t *testing.T) {
			t.Parallel()
			cp := &answerThenPersist{answer: answer.write, answered: 1}
			db, r := newAnswerReporter(t, cp)
			enqueueAssistant(t, r, "old-1")
			if err := r.SetSessionID("sess-2"); err != nil {
				t.Fatalf("switch refused on an answer that is not SAM's: %v", err)
			}
			if cp.requests.Load() == 0 {
				t.Fatal("the drain never reached the stand-in")
			}
			if r.awaitingCredential("test-token") || r.terminalPersistenceStopped() {
				t.Fatal("the drain stopped delivery on an answer that is not SAM's")
			}
			if quarantinedCount(t, db) != 1 {
				t.Fatal("the undelivered original was not kept")
			}
			// Liveness: delivery continues for the new session.
			enqueueAssistant(t, r, "new-1")
			r.flush()
			if got := cp.persistedIDs(); got != "new-1" {
				t.Fatalf("persisted = %q, want the new session's message", got)
			}
		})
	}
}
