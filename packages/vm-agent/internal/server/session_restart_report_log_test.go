package server

import (
	"bytes"
	"encoding/base64"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"
)

// lockedLog collects log lines written from several goroutines.
type lockedLog struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (l *lockedLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

func (l *lockedLog) lines(prefix string) []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	var found []string
	for _, line := range strings.Split(l.buf.String(), "\n") {
		if strings.Contains(line, prefix) {
			found = append(found, line)
		}
	}
	return found
}

// When SAM does not take a restart report, the log says what SAM answered, shortened and without
// anything that looks like a credential.
func TestARefusedRestartReportIsLoggedWithWhatSAMSaid(t *testing.T) {
	delay, tries := sessionResumeDelay, restartReportTries
	sessionResumeDelay, restartReportTries = time.Millisecond, 2
	defer func() { sessionResumeDelay, restartReportTries = delay, tries }()
	logs := &lockedLog{}
	original := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(logs, nil)))
	defer slog.SetDefault(original)

	vm := newRentedVM(t)
	s := vm.startAgent("hang")
	vm.startChat(s, "session")
	waitUntil(t, func() bool { return vm.listed(s, "session") == "prompting" }, "the turn")
	// A made-up token-shaped value, built at run time so no token-shaped literal sits in the tree.
	token := strings.Join([]string{
		base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256"}`)),
		base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"workspace"}`)),
		"fixture-signature-0",
	}, ".")
	vm.mu.Lock()
	vm.deaf = 1000
	vm.refusalBody = "store unavailable for this chat " + token + " " + strings.Repeat("x", 2000)
	vm.mu.Unlock()
	resumeAndWait(t, vm.startAgent("success"))
	vm.mu.Lock()
	vm.deaf = 0
	vm.mu.Unlock()

	given := logs.lines("SAM was not told how a chat came back")
	if len(given) != 1 {
		t.Fatalf("give-up lines: %q", given)
	}
	retried := logs.lines("SAM not told yet how a chat came back")
	if len(retried) == 0 {
		t.Fatalf("no retry line was logged")
	}
	for _, line := range append(given, retried...) {
		if !strings.Contains(line, "store unavailable for this chat") {
			t.Errorf("SAM's answer is missing: %s", line)
		}
		if strings.Contains(line, token) {
			t.Errorf("a credential was logged: %s", line)
		}
		if strings.Contains(line, strings.Repeat("x", maxRestartErrorLength)) {
			t.Errorf("SAM's answer was not shortened: %d bytes", len(line))
		}
	}
}
