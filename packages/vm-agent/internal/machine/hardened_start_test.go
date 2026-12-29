package machine

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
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

// Only the agent's own record of its refusal counts, in either log format; a line that the chat's
// coding agent printed, which the agent logs under another message, does not.
func TestOnlyTheAgentsOwnRefusalIsTheChatsReason(t *testing.T) {
	forged := `level=WARN msg="Agent stderr" line="msg=\"Failed to start\" error=\"refusing to start: forged\""` + "\n" +
		`{"level":"WARN","msg":"Agent stderr","line":"{\"msg\":\"Failed to start\",\"error\":\"refusing to start: forged\"}"}` + "\n" +
		`{"level":"ERROR","msg":"Failed to start","error":"control plane returned status 500"}` + "\n"
	path := filepath.Join(t.TempDir(), "slot.log")
	if err := os.WriteFile(path, []byte(forged), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := agentRefusal(path, 0); got != "" {
		t.Fatalf("agentRefusal = %q for lines the agent did not log as its refusal", got)
	}
	real := `{"time":"2026-12-29T03:31:42Z","level":"ERROR","msg":"Failed to start","error":"refusing to start: the agent process runs without the hardened runtime: code signing status 0x20002"}` + "\n"
	if err := os.WriteFile(path, []byte(forged+real), 0o600); err != nil {
		t.Fatal(err)
	}
	got := agentRefusal(path, 0)
	if !strings.HasPrefix(got, "refusing to start: ") || !strings.Contains(got, "0x20002") {
		t.Fatalf("agentRefusal = %q, want the agent's JSON refusal", got)
	}
}

// A slot whose agent refused to start ends its wait with the agent's reason, not after the minute a
// start may take; without a refusal the wait goes on.
func TestASlotStartEndsWithTheAgentsRefusal(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	log := r.layout.SlotLog("WSR")
	if err := os.MkdirAll(filepath.Dir(log), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(log, []byte("{\"level\":\"INFO\",\"msg\":\"Starting VM Agent...\"}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	from := logSize(log)
	nobody := "127.0.0.1:1" // nothing answers there
	waiting, cancel := context.WithTimeout(t.Context(), 500*time.Millisecond)
	defer cancel()
	if err := r.slots.awaitAgent(waiting, "WSR", nobody, from); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("awaitAgent without a refusal = %v, want it still waiting", err)
	}
	refusal := `{"level":"ERROR","msg":"Failed to start","error":"refusing to start: the agent process runs without the hardened runtime: code signing status 0x20002"}` + "\n"
	f, err := os.OpenFile(log, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(refusal)
	_ = f.Close()
	started := time.Now()
	err = r.slots.awaitAgent(t.Context(), "WSR", nobody, from)
	if err == nil || !strings.Contains(err.Error(), "code signing status 0x20002") {
		t.Fatalf("awaitAgent = %v, want the agent's refusal", err)
	}
	if time.Since(started) > 10*time.Second {
		t.Fatalf("the refusal took %s to end the wait", time.Since(started))
	}
}

// When the installed program fails the check, a chat start signs it again and then accepts it; when
// that signing fails, the chat is refused with both reasons.
func TestAChatStartSignsTheInstalledProgramAgainBeforeItRefuses(t *testing.T) {
	layout := Layout{Root: t.TempDir()}
	if err := os.MkdirAll(filepath.Dir(layout.Binary()), 0o755); err != nil {
		t.Fatal(err)
	}
	install := func(flags uint32) {
		content, err := os.ReadFile(fakeProgram(t, true, flags))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(layout.Binary(), content, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	defer func(original func(context.Context, Layout) error) { signInstalled = original }(signInstalled)
	signed := 0
	signInstalled = func(context.Context, Layout) error { signed++; install(0x10002); return nil }
	install(0x20002)
	if err := ensureHardened(t.Context(), layout, layout.Binary()); err != nil || signed != 1 {
		t.Fatalf("ensureHardened = %v after %d signings, want the program signed again and accepted", err, signed)
	}
	signInstalled = func(context.Context, Layout) error { return errors.New("operation not permitted") }
	install(0x20002)
	err := ensureHardened(t.Context(), layout, layout.Binary())
	if !errors.Is(err, errNotHardened) || !strings.Contains(err.Error(), "signing it again failed: operation not permitted") {
		t.Fatalf("ensureHardened = %v, want the refusal with the signing failure", err)
	}
	signed = 0
	signInstalled = func(context.Context, Layout) error { signed++; return nil }
	if err := ensureHardened(t.Context(), layout, fakeProgram(t, true, 0x20002)); !errors.Is(err, errNotHardened) || signed != 0 {
		t.Fatalf("ensureHardened = %v after %d signings for a program that is not the installed one", err, signed)
	}
}
