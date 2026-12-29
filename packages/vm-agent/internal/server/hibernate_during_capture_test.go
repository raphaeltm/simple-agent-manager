package server

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"
)

// blockCaptures makes every capture of s wait for release, and reports each start.
func blockCaptures(s *Server) (started chan struct{}, release chan struct{}) {
	started, release = make(chan struct{}, 4), make(chan struct{})
	s.sessionSnapshotRunner = func(ctx context.Context, _ *sessionSnapshotHandlerInput) (map[string]interface{}, error) {
		started <- struct{}{}
		select {
		case <-release:
			return map[string]interface{}{"status": "available"}, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return started, release
}

func awaitCapture(t *testing.T, started chan struct{}) {
	t.Helper()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("the capture did not start")
	}
}

const (
	afterTurnCapture = `{"chatSessionId":"chat-1","runtime":"cf-container","background":true,"purpose":"checkpoint"}`
	sleepCapture     = `{"chatSessionId":"chat-1","runtime":"cf-container","background":true,"purpose":"sleep","workspaceCallbackToken":"fresh-workspace-token"}`
)

// After each turn the workspace is saved. A sleep that arrived during that save waited for the
// workspace lock until the control plane gave up on it, and the sleep was refused.
func TestSleepDuringTheAfterTurnCaptureIsAnsweredAtOnceAndAcceptedAfterIt(t *testing.T) {
	s := newEvictionTestServer()
	started, release := blockCaptures(s)
	if rec := hibernateRequestForEvictionTest(t, s, afterTurnCapture); rec.Code != http.StatusAccepted || !strings.Contains(rec.Body.String(), `"accepted":true`) {
		t.Fatalf("after-turn capture = %d %s", rec.Code, rec.Body.String())
	}
	awaitCapture(t, started)

	answered := make(chan string, 1)
	go func() {
		rec := hibernateRequestForEvictionTest(t, s, sleepCapture)
		answered <- http.StatusText(rec.Code) + rec.Body.String()
	}()
	select {
	case answer := <-answered:
		if !strings.HasPrefix(answer, "Accepted") || !strings.Contains(answer, `"accepted":false`) {
			t.Fatalf("sleep during the capture = %s", answer)
		}
	case <-time.After(2 * time.Second):
		close(release)
		<-answered
		t.Fatal("the sleep request waited for the after-turn capture")
	}

	close(release)
	deadline := time.Now().Add(5 * time.Second)
	for {
		rec := hibernateRequestForEvictionTest(t, s, sleepCapture)
		if strings.Contains(rec.Body.String(), `"accepted":true`) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the sleep was never accepted: %d %s", rec.Code, rec.Body.String())
		}
		time.Sleep(10 * time.Millisecond)
	}
	awaitCapture(t, started)
	if token := s.callbackTokenForWorkspace("workspace-1"); token != "fresh-workspace-token" {
		t.Fatalf("the accepted sleep did not deliver its callback token: %q", token)
	}
}

// Nobody repeats the capture asked for after a turn: refused, that turn would not be saved.
func TestAnAfterTurnCaptureDuringAnotherCaptureWaits(t *testing.T) {
	s := newEvictionTestServer()
	started, release := blockCaptures(s)
	hibernateRequestForEvictionTest(t, s, afterTurnCapture)
	awaitCapture(t, started)

	answered := make(chan string, 1)
	go func() { answered <- hibernateRequestForEvictionTest(t, s, afterTurnCapture).Body.String() }()
	select {
	case answer := <-answered:
		t.Fatalf("the second capture was turned away at once: %s", answer)
	case <-time.After(time.Second):
	}
	close(release)
	<-answered
}

// An eviction's final capture holds the snapshot lock too. "Busy, ask again" would be wrong there.
func TestSleepDuringAnEvictionIsRefused(t *testing.T) {
	s := newEvictionTestServer()
	s.markEvictionFinalizing("workspace-1")
	lock := s.sessionSnapshotLock("chat-1")
	if !lock.TryLock() {
		t.Fatal("the snapshot lock is not free")
	}
	defer lock.Unlock()
	if rec := hibernateRequestForEvictionTest(t, s, sleepCapture); rec.Code != http.StatusConflict {
		t.Fatalf("sleep during an eviction = %d %s", rec.Code, rec.Body.String())
	}
}

// A refused request must give the chat's snapshot lock back, or no later capture could run.
func TestARefusedSleepCaptureReleasesTheSnapshotLock(t *testing.T) {
	s := newEvictionTestServer()
	delete(s.workspaces, "workspace-1")
	withoutToken := strings.Replace(afterTurnCapture, "checkpoint", "sleep", 1)
	if rec := hibernateRequestForEvictionTest(t, s, withoutToken); rec.Code != http.StatusNotFound {
		t.Fatalf("capture of a missing workspace = %d %s", rec.Code, rec.Body.String())
	}
	if !s.sessionSnapshotLock("chat-1").TryLock() {
		t.Fatal("the refused request kept the snapshot lock")
	}
}
