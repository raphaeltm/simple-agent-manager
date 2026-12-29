package machine

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// installProgram puts a fake program with the given code directory flags in place as the installed one.
func installProgram(t *testing.T, layout Layout, flags uint32) {
	t.Helper()
	raw, err := os.ReadFile(fakeProgram(t, true, flags))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(layout.Binary()), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(layout.Binary(), raw, 0o755); err != nil {
		t.Fatal(err)
	}
}

// signWith replaces how the installed program is signed (codesign does nothing off a Mac) and counts
// the signings.
func signWith(t *testing.T, sign func(Layout) error) *int {
	t.Helper()
	calls := 0
	previous := signInstalled
	signInstalled = func(_ context.Context, layout Layout) error {
		calls++
		return sign(layout)
	}
	t.Cleanup(func() { signInstalled = previous })
	return &calls
}

func newStateLayout(t *testing.T) Layout {
	t.Helper()
	layout := Layout{Root: t.TempDir()}
	if err := os.MkdirAll(layout.State(), 0o700); err != nil {
		t.Fatal(err)
	}
	return layout
}

// A service that found its program unsigned and signed it starts again from the signed file, once.
func TestTheServiceStartsAgainFromTheProgramItSigned(t *testing.T) {
	layout := newStateLayout(t)
	installProgram(t, layout, 0x2)
	signWith(t, func(l Layout) error { installProgram(t, l, 0x10002); return nil })
	now := time.Date(2026, 12, 29, 3, 0, 0, 0, time.UTC)

	if !layout.signAtStart(t.Context(), now) {
		t.Fatal("the service does not start again from the program it signed")
	}
	if err := checkHardenedFile(layout.Binary()); err != nil {
		t.Fatalf("installed program after signing: %v", err)
	}
	// The next start finds it signed and runs on.
	if layout.signAtStart(t.Context(), now.Add(time.Second)) {
		t.Fatal("the service starts again although its program is signed")
	}
}

// Something outside SAM puts an unsigned program back before every start: the service signs it each
// time but starts again at most once per signedRestartPause, instead of restarting, and taking every
// chat on the Mac down, over and over.
func TestTheServiceDoesNotKeepStartingAgainWhenItsProgramIsUnsignedAtEveryStart(t *testing.T) {
	layout := newStateLayout(t)
	signs := signWith(t, func(l Layout) error { installProgram(t, l, 0x10002); return nil })
	now := time.Date(2026, 12, 29, 3, 0, 0, 0, time.UTC)

	restarts := 0
	for start := range 20 {
		installProgram(t, layout, 0x2) // put back before every start
		if layout.signAtStart(t.Context(), now.Add(time.Duration(start)*10*time.Second)) {
			restarts++
		}
	}
	if restarts != 1 {
		t.Fatalf("started again %d times in 20 starts within %v, want 1", restarts, signedRestartPause)
	}
	if *signs != 20 {
		t.Fatalf("signed %d times, want at every start (20)", *signs)
	}
	if err := checkHardenedFile(layout.Binary()); err != nil {
		t.Fatalf("installed program left unsigned: %v", err)
	}
	// Once the pause has passed it may start again.
	installProgram(t, layout, 0x2)
	if !layout.signAtStart(t.Context(), now.Add(signedRestartPause+time.Minute)) {
		t.Fatal("the service does not start again from the signed program after the pause")
	}
}

// When signing fails, or reports success but leaves the program unsigned, the service runs on
// without starting again; chats are then refused at their start with the reason (ensureHardened).
func TestTheServiceRunsOnWhenItsProgramCannotBeSigned(t *testing.T) {
	now := time.Date(2026, 12, 29, 3, 0, 0, 0, time.UTC)
	for name, sign := range map[string]func(Layout) error{
		"signing fails":           func(Layout) error { return errors.New("operation not permitted") },
		"signing leaves unsigned": func(Layout) error { return nil },
	} {
		t.Run(name, func(t *testing.T) {
			layout := newStateLayout(t)
			installProgram(t, layout, 0x2)
			signWith(t, sign)
			for start := range 5 {
				if layout.signAtStart(t.Context(), now.Add(time.Duration(start)*time.Second)) {
					t.Fatalf("start %d: the service starts again from a program that is not signed", start)
				}
			}
			if _, err := os.Stat(layout.signedRestartFile()); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("a restart was recorded (%v)", err)
			}
			if _, err := (accountLauncher{layout}).Start(t.Context(), launchSpec{WorkspaceID: "ws-1", Binary: layout.Binary()}); !errors.Is(err, errNotHardened) {
				t.Fatalf("a chat start = %v, want the hardened-runtime refusal", err)
			}
		})
	}
}

// A program already signed so is left alone: no signing, no restart.
func TestTheServiceLeavesASignedProgramAlone(t *testing.T) {
	layout := newStateLayout(t)
	installProgram(t, layout, 0x10002)
	signs := signWith(t, func(Layout) error { return nil })
	if layout.signAtStart(t.Context(), time.Now()) || *signs != 0 {
		t.Fatalf("signed program: restart or %d signings", *signs)
	}
}

// A record that cannot be written would leave nothing to bound the next restart with, so the service
// runs on instead of starting again.
func TestTheServiceRunsOnWhenItCannotRecordTheRestart(t *testing.T) {
	layout := newStateLayout(t)
	installProgram(t, layout, 0x2)
	signWith(t, func(l Layout) error { installProgram(t, l, 0x10002); return nil })
	if err := os.Mkdir(layout.signedRestartFile(), 0o700); err != nil { // fails even as root
		t.Fatal(err)
	}
	if layout.signAtStart(t.Context(), time.Now()) {
		t.Fatal("the service starts again although the restart could not be recorded")
	}
	if err := checkHardenedFile(layout.Binary()); err != nil {
		t.Fatalf("the program is not left signed: %v", err)
	}
}

// A garbled record, or one dated after now (the clock went back), allows one start from the signed
// program; the record written then bounds the next one again.
func TestAnUnusableRestartRecordAllowsOneRestartThenBoundsAgain(t *testing.T) {
	now := time.Date(2026, 12, 29, 3, 0, 0, 0, time.UTC)
	for name, content := range map[string]string{
		"garbled":       "{not json",
		"in the future": `{"at":"2026-12-29T05:00:00Z"}`,
	} {
		t.Run(name, func(t *testing.T) {
			layout := newStateLayout(t)
			signWith(t, func(l Layout) error { installProgram(t, l, 0x10002); return nil })
			if err := os.WriteFile(layout.signedRestartFile(), []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
			installProgram(t, layout, 0x2)
			if !layout.signAtStart(t.Context(), now) {
				t.Fatal("the service does not start again from the program it signed")
			}
			var last signedRestart
			if err := readJSON(layout.signedRestartFile(), &last); err != nil || !last.At.Equal(now) {
				t.Fatalf("record after the restart: %+v, %v", last, err)
			}
			installProgram(t, layout, 0x2)
			if layout.signAtStart(t.Context(), now.Add(time.Minute)) {
				t.Fatal("the service starts again a minute after the last time")
			}
		})
	}
}
