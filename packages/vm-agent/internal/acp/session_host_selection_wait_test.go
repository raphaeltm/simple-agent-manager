package acp

import (
	"context"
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

	h.finishAgentSelection() // the first selection resolves; the other is still under way
	select {
	case <-waited:
		t.Fatal("the wait ended while a selection was still under way")
	case <-time.After(100 * time.Millisecond):
	}
	h.finishAgentSelection()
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
	h.finishAgentSelection()
}

// The wait ends with its context: a caller is never held past its own deadline.
func TestWaitForAgentSelectionEndsWithItsContext(t *testing.T) {
	h := newTestSessionHost(t)
	if _, started := h.beginAgentSelection("claude-code", ""); !started {
		t.Fatal("the selection did not begin")
	}
	defer h.finishAgentSelection()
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
