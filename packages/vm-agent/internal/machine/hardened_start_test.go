package machine

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A chat's agent is not started from a program signed without the hardened runtime: the refusal
// comes before any account or file of the chat is touched.
func TestAChatsAgentIsNotStartedFromAProgramNotSignedSo(t *testing.T) {
	layout := Layout{Root: t.TempDir()}
	_, err := accountLauncher{layout}.Start(t.Context(), launchSpec{WorkspaceID: "ws-1", Binary: fakeProgram(t, true, 0x20002)})
	if !errors.Is(err, errNotHardened) {
		t.Fatalf("Start = %v, want the hardened-runtime refusal", err)
	}
	if _, statErr := os.Stat(layout.Chats()); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("the chats folder exists after the refusal (%v): an account was prepared", statErr)
	}
}

// The check a chat start makes accepts a hardened program, and for the installed program it tries
// to sign it again before it refuses (a no-op off a Mac, so it still refuses here).
func TestAChatStartChecksTheProgramAndSignsTheInstalledOneAgain(t *testing.T) {
	layout := Layout{Root: t.TempDir()}
	if err := ensureHardened(t.Context(), layout, fakeProgram(t, true, 0x10002)); err != nil {
		t.Fatalf("hardened program refused: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(layout.Binary()), 0o755); err != nil {
		t.Fatal(err)
	}
	unsigned, err := os.ReadFile(fakeProgram(t, true, 0x20002))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(layout.Binary(), unsigned, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := ensureHardened(t.Context(), layout, layout.Binary()); !errors.Is(err, errNotHardened) {
		t.Fatalf("installed program signed without the hardened runtime: got %v", err)
	}
}

// The reason a chat records is the agent's own refusal from this start, not a line an earlier start
// left in the same log, and not a timeout.
func TestAnAgentsRefusalFromThisStartIsTheChatsReason(t *testing.T) {
	path := filepath.Join(t.TempDir(), "slot.log")
	earlier := `level=ERROR msg="Failed to start" error="refusing to start: earlier"` + "\n"
	if err := os.WriteFile(path, []byte(earlier), 0o600); err != nil {
		t.Fatal(err)
	}
	from := logSize(path)
	if got := agentRefusal(path, from); got != "" {
		t.Fatalf("an earlier start's line counted: %q", got)
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString("level=INFO msg=\"Configuration loaded\"\n" +
		`level=ERROR msg="Failed to start" error="refusing to start: the agent process runs without the hardened runtime: code signing status 0x20002"` + "\n")
	_ = f.Close()
	got := agentRefusal(path, from)
	if !strings.Contains(got, "code signing status 0x20002") {
		t.Fatalf("agentRefusal = %q, want this start's refusal", got)
	}
	if agentRefusal(filepath.Join(t.TempDir(), "missing.log"), 0) != "" {
		t.Fatal("a missing log gave a reason")
	}
}
