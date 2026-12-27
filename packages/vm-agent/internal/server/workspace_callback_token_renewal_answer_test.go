package server

import (
	"net/http"
	"testing"
	"time"
)

// An answer that is not SAM's must not latch renewal: the workspace token is
// presented again after back-off and renews once the path clears. Driven
// through the real post-heartbeat renewal pass against a stand-in server.
func TestWorkspaceTokenRenewal_AnswerNotFromSAMIsRetried(t *testing.T) {
	for _, answer := range intermediaryAnswers(renewalResponseMaxBytes) {
		t.Run(answer.name, func(t *testing.T) {
			h := newRenewalHarness(t, renewalEpoch)
			first := workspaceTestToken(t, renewalTestWorkspace, renewalEpoch, 24*time.Hour)
			h.addWorkspace(renewalTestWorkspace, first)
			h.cp.mu.Lock()
			h.cp.rawRespond = answer.write
			h.cp.mu.Unlock()

			h.pass(13 * time.Hour) // due: first attempt meets the intermediary
			if got := len(h.cp.renewalRequests()); got != 1 {
				t.Fatalf("renewal requests = %d, want 1", got)
			}
			if renewalLatched(h, renewalTestWorkspace) {
				t.Fatal("an answer that is not SAM's latched renewal")
			}
			h.pass(time.Minute) // back-off of one failure (RetryInitial)
			if got := len(h.cp.renewalRequests()); got != 2 {
				t.Fatalf("renewal requests after back-off = %d, want a retry", got)
			}

			// The path clears; the next attempt renews.
			second := workspaceTestToken(t, renewalTestWorkspace, h.clock, 24*time.Hour)
			h.cp.renewWith(second)
			h.pass(2 * time.Minute) // back-off of two failures
			if h.token(renewalTestWorkspace) != second {
				t.Fatal("renewal did not resume once the intermediary stopped answering")
			}
		})
	}
}

// SAM's own refusal keeps its scoped stop: the token is presented once and not
// again until a different token arrives (rule 54.13). This is the control for
// the test above: the same loop, the same timing, SAM's answer.
func TestWorkspaceTokenRenewal_SAMRefusalLatches(t *testing.T) {
	for _, answer := range samRefusals() {
		t.Run(answer.name, func(t *testing.T) {
			h := newRenewalHarness(t, renewalEpoch)
			first := workspaceTestToken(t, renewalTestWorkspace, renewalEpoch, 24*time.Hour)
			h.addWorkspace(renewalTestWorkspace, first)
			h.cp.mu.Lock()
			h.cp.rawRespond = answer.write
			h.cp.mu.Unlock()

			h.pass(13 * time.Hour)
			h.pass(time.Minute)
			h.pass(2 * time.Minute)
			h.pass(time.Hour)
			if got := len(h.cp.renewalRequests()); got != 1 {
				t.Fatalf("a token SAM refused was presented %d times, want once", got)
			}
			if !renewalLatched(h, renewalTestWorkspace) {
				t.Fatal("SAM's refusal did not latch renewal")
			}
			if h.token(renewalTestWorkspace) != first {
				t.Fatal("a refusal must not change the workspace token")
			}
		})
	}
}

// The renewal route's refusal of the node credential is not a verdict on the
// workspace token, so it is retried, like an intermediary's answer.
func TestWorkspaceTokenRenewal_NodeCredentialRefusalIsRetried(t *testing.T) {
	h := newRenewalHarness(t, renewalEpoch)
	h.addWorkspace(renewalTestWorkspace, workspaceTestToken(t, renewalTestWorkspace, renewalEpoch, 24*time.Hour))
	h.cp.respondWith(http.StatusForbidden, `{"error":"NODE_CALLBACK_FORBIDDEN","message":"Node is not active"}`)
	h.pass(13 * time.Hour)
	h.pass(time.Minute)
	if got := len(h.cp.renewalRequests()); got != 2 || renewalLatched(h, renewalTestWorkspace) {
		t.Fatalf("node credential refusal: %d requests, latched=%v; want a retry", got, renewalLatched(h, renewalTestWorkspace))
	}
}

func renewalLatched(h *renewalHarness, workspaceID string) bool {
	h.s.tokenRenewal.mu.Lock()
	defer h.s.tokenRenewal.mu.Unlock()
	return h.s.tokenRenewal.state[workspaceID].rejected
}
