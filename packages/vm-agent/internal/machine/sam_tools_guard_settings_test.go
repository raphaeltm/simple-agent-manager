package machine

import (
	"bytes"
	"errors"
	"fmt"
	"log"
	"log/slog"
	"os"
	"os/exec"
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
	// slog.SetDefault also points the log package at the new handler; putting slog back does not
	// undo that, so log's own output and flags are put back too.
	previous, writer, flags := slog.Default(), log.Writer(), log.Flags()
	slog.SetDefault(slog.New(slog.NewTextHandler(out, nil)))
	t.Cleanup(func() {
		slog.SetDefault(previous)
		log.SetOutput(writer)
		log.SetFlags(flags)
	})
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

// The settings come from the machine service's environment when it starts: a test binary started with
// them set runs with them.
func TestTheRetrySettingsComeFromTheServiceEnvironment(t *testing.T) {
	const child = "SAM_TEST_RETRY_SETTINGS_CHILD"
	if os.Getenv(child) == "1" {
		fmt.Printf("settings %s %s %d %v\n", samToolsOwnerRetryWindow, samToolsOwnerRetryPause, samToolsOutsiderTriesUnderLoad, samToolsRetrySettingsRefused)
		return
	}
	run := exec.Command(os.Args[0], "-test.run=^TestTheRetrySettingsComeFromTheServiceEnvironment$")
	run.Env = append(os.Environ(), child+"=1", samToolsOwnerRetryWindowEnv+"=2500ms", samToolsOwnerRetryPauseEnv+"=50ms", samToolsOutsiderTriesEnv+"=2")
	out, err := run.CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if !strings.Contains(string(out), "settings 2.5s 50ms 2 <nil>") {
		t.Fatalf("the service did not run with its environment's settings:\n%s", out)
	}
}
