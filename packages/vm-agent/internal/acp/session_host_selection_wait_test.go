package acp

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// A selection of another agent type can overlap one in progress (the duplicate guard only stops
// the same type). A caller waiting for "the selection in progress" must wait for both: the first
// one finishing must neither wake it early nor leave a later waiter on a channel nobody closes.
func TestWaitForAgentSelectionCoversOverlappingSelections(t *testing.T) {
	h := newTestSessionHost(t)
	if _, started := h.beginAgentSelection("claude-code", ""); !started {
		t.Fatal("the first selection did not begin")
	}
	if _, started := h.beginAgentSelection("openai-codex", ""); !started {
		t.Fatal("the overlapping selection of another agent did not begin")
	}
	waited := make(chan struct{})
	go func() {
		defer close(waited)
		h.WaitForAgentSelection(context.Background())
	}()

	h.finishAgentSelection("claude-code") // the first selection resolves; the other is still under way
	select {
	case <-waited:
		t.Fatal("the wait ended while a selection was still under way")
	case <-time.After(100 * time.Millisecond):
	}
	h.finishAgentSelection("openai-codex")
	select {
	case <-waited:
	case <-time.After(5 * time.Second):
		t.Fatal("the wait never ended after every selection resolved")
	}
	// Liveness: with nothing under way the wait returns at once, and a new selection can begin.
	h.WaitForAgentSelection(context.Background())
	if _, started := h.beginAgentSelection("claude-code", ""); !started {
		t.Fatal("no selection could begin after both resolved")
	}
	h.finishAgentSelection("claude-code")
}

// The wait ends with its context: a caller is never held past its own deadline.
func TestWaitForAgentSelectionEndsWithItsContext(t *testing.T) {
	h := newTestSessionHost(t)
	if _, started := h.beginAgentSelection("claude-code", ""); !started {
		t.Fatal("the selection did not begin")
	}
	defer h.finishAgentSelection("claude-code")
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		h.WaitForAgentSelection(ctx)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the wait outlived its context")
	}
}

// While a selection of one agent type is still fetching its credential, a selection of another
// type that failed must not block that type's retry: the retry runs. Each selection is counted
// against its own type, so the failed one no longer counts once it has finished.
func TestARetryOfAFailedSelectionRunsWhileAnotherAgentTypeIsStillSelecting(t *testing.T) {
	installFakeAgentBinary(t, "claude-agent-acp")
	claudeFetching := make(chan struct{})
	releaseClaude := make(chan struct{})
	var claudeOnce sync.Once
	var codexFetches atomic.Int32
	keySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.URL.Path, "/agent-key") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		var body struct {
			AgentType string `json:"agentType"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		switch body.AgentType {
		case "claude-code":
			claudeOnce.Do(func() { close(claudeFetching) })
			<-releaseClaude
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"apiKey":"test-api-key","credentialKind":"api-key"}`))
		case "openai-codex":
			// A permanent refusal: a 5xx answer would be retried inside fetchAgentKey.
			codexFetches.Add(1)
			w.WriteHeader(http.StatusForbidden)
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(keySrv.Close)
	host := newRestoreTestHost(t, keySrv.URL, newFakeACPServer(true, false), nil)
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseClaude) }) }
	t.Cleanup(func() { release(); host.Stop() })

	claudeDone := make(chan struct{})
	go func() {
		defer close(claudeDone)
		host.SelectAgent(context.Background(), "claude-code")
	}()
	select {
	case <-claudeFetching:
	case <-time.After(5 * time.Second):
		t.Fatal("the claude selection never reached its credential fetch")
	}

	if ran, _ := host.SelectAgent(context.Background(), "openai-codex"); !ran {
		t.Fatal("the first codex selection did not run")
	}
	if got := host.Status(); got != HostError {
		t.Fatalf("host status after the failed codex selection = %q, want %q", got, HostError)
	}
	// The retry, while the claude selection still holds its credential fetch open.
	select {
	case <-claudeDone:
		t.Fatal("the claude selection ended early, so the retry would not overlap it")
	default:
	}
	if ran, _ := host.SelectAgent(context.Background(), "openai-codex"); !ran {
		t.Fatal("the codex retry was skipped as a duplicate of a selection that had already failed")
	}
	if got := codexFetches.Load(); got != 2 {
		t.Fatalf("codex credential fetches = %d, want 2 (the retry must run)", got)
	}

	release()
	select {
	case <-claudeDone:
	case <-time.After(5 * time.Second):
		t.Fatal("the claude selection never finished")
	}
}
