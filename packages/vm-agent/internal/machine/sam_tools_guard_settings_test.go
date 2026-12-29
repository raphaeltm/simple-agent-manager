package machine

import (
	"bytes"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"
)

// lockedBuffer collects log lines written from the watch's goroutine.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// captureLogs sends slog's lines to a buffer until the test ends.
func captureLogs(t *testing.T) *lockedBuffer {
	t.Helper()
	out := &lockedBuffer{}
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(out, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	return out
}

// On a Mac the service records, at its first check, the settings the check runs with, once, and why
// overrides were not used when they were not.
func TestAMacRecordsItsCheckSettingsOnceAtTheFirstCheck(t *testing.T) {
	r, upstream := macToolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	if samEntry(t, got) == nil {
		t.Fatal("the chat got no SAM tools")
	}
	previous := samToolsRetrySettingsRefused
	samToolsRetrySettingsRefused = errors.New("SAM_TOOLS_FILTER_CHECK_OWNER_RETRY_WINDOW=\"6s\" not used")
	t.Cleanup(func() { samToolsRetrySettingsRefused = previous })
	logs := captureLogs(t)
	watch(t, r.slots)

	eventually(t, "the settings are recorded", func() bool { return strings.Contains(logs.String(), "SAM tools check settings") })
	time.Sleep(100 * time.Millisecond) // several more checks
	text := logs.String()
	if n := strings.Count(text, "SAM tools check settings"); n != 1 {
		t.Fatalf("recorded %d times:\n%s", n, text)
	}
	for _, want := range []string{"interval=20ms", "ownerRetryWindow=3s", "ownerRetryPause=100ms", "outsiderTriesUnderLoad=3", "timeout=" + samToolsGuardTimeout.String(),
		"SAM tools check retry settings not used", "OWNER_RETRY_WINDOW"} {
		if !strings.Contains(text, want) {
			t.Errorf("the log lacks %q:\n%s", want, text)
		}
	}
}
