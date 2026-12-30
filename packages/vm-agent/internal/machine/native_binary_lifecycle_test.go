package machine

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/sysinfo"
)

func TestNewNativePublicationRefusesLabelFailure(t *testing.T) {
	for _, operation := range []string{"install", "upgrade"} {
		t.Run(operation, func(t *testing.T) {
			r := newRig(t, &stubLauncher{})
			l := r.layout
			root, err := filepath.EvalSymlinks(l.Root)
			if err != nil {
				t.Fatal(err)
			}
			l.Root = root
			if err := writeJSONFile(l.Identity(), r.slots.cp.id); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(l.Binary(), []byte("working native version"), 0o755); err != nil {
				t.Fatal(err)
			}
			before, _ := os.Stat(l.Binary())
			next := l.Binary() + ".next"
			if err := os.WriteFile(next, []byte("next native version"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(l.previousBinary(), []byte("previous native version"), 0o755); err != nil {
				t.Fatal(err)
			}
			refused := errors.New("native label policy unavailable")
			calls := 0
			saved := nativeExecutableLabel
			nativeExecutableLabel = func(_ context.Context, object, final string) error {
				calls++
				if final != l.Binary() {
					t.Errorf("policy looked up for staging path: %s", final)
				}
				want := next
				if operation == "install" {
					if object == l.Binary() || filepath.Dir(object) != filepath.Dir(l.Binary()) {
						t.Error("install was not guarded before native publication")
					}
				} else if object != want {
					t.Errorf("%s guarded %s instead of %s", operation, object, want)
				}
				return refused
			}
			t.Cleanup(func() { nativeExecutableLabel = saved })
			err = nil
			switch operation {
			case "install":
				err = installSelf(l.Binary())
			case "upgrade":
				err = l.replaceBinary(next, "next")
			}
			if !errors.Is(err, refused) || calls != 1 {
				t.Fatalf("%s did not refuse at its native policy guard: calls=%d err=%v", operation, calls, err)
			}
			after, _ := os.Stat(l.Binary())
			if !os.SameFile(before, after) {
				t.Fatal("label refusal replaced working native inode")
			}
			if raw, _ := os.ReadFile(l.Binary()); string(raw) != "working native version" {
				t.Fatal("label refusal changed native bytes")
			}
		})
	}
}

// An old updater can install this version without the new label/path checks.
// A repair failure must neither stop this already-running process nor disable
// the rollback the previous release could perform.
func TestRunningServiceSurvivesRepairFailureAndCanRollBack(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("uses the Linux launcher's Docker prerequisite as a startup boundary")
	}
	r := updated(t)
	if err := writeJSONFile(r.layout.Identity(), r.slots.cp.id); err != nil {
		t.Fatal(err)
	}
	if err := writeJSONFile(r.layout.trialFile(), trial{Version: sysinfo.Version, Starts: trialStarts - 1}); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", t.TempDir()) // Fail at the next real boundary, before any host command runs.
	var logs bytes.Buffer
	savedLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(savedLogger) })
	saved := nativeExecutableLabel
	calls := 0
	nativeExecutableLabel = func(context.Context, string, string) error {
		calls++
		return errors.New("test: native repair unavailable")
	}
	t.Cleanup(func() { nativeExecutableLabel = saved })
	err := run(r.layout)
	if err == nil || !strings.Contains(err.Error(), "SAM needs a running Docker") {
		t.Fatalf("startup ended at repair instead of continuing to its launcher: %v", err)
	}
	if calls != 1 || r.binary() != "new" || !strings.Contains(logs.String(), "native repair unavailable") {
		t.Fatalf("startup repair failure was not observable without replacing the running version: calls=%d bytes=%q log=%q", calls, r.binary(), logs.String())
	}
	logs.Reset()
	if err := run(r.layout); !errors.Is(err, errUpdated) || r.binary() != "before" {
		t.Fatalf("real startup did not restore the previous release: %v, bytes=%q", err, r.binary())
	}
	if calls != 2 || !strings.Contains(logs.String(), "native repair unavailable") || !r.layout.failedLately(sysinfo.Version) {
		t.Fatalf("rollback did not record its repair failure and failed trial: calls=%d log=%q", calls, logs.String())
	}
}

func TestTrialDeadlineRollsBackDespiteRepairFailure(t *testing.T) {
	r := updated(t)
	saved := nativeExecutableLabel
	nativeExecutableLabel = func(context.Context, string, string) error {
		return errors.New("test: rollback repair unavailable")
	}
	t.Cleanup(func() { nativeExecutableLabel = saved })
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	undone := make(chan error, 1)
	if err := r.layout.beginTrial(ctx, time.Millisecond, func(err error) { undone <- err }); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-undone:
		if !errors.Is(err, errUpdated) || r.binary() != "before" || !r.layout.failedLately(sysinfo.Version) {
			t.Fatalf("deadline did not restore the previous release: %v, bytes=%q", err, r.binary())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("repair failure prevented trial deadline rollback")
	}
}

func TestStartupRepairCannotPublishAfterRollback(t *testing.T) {
	l, source := executableFixture(t)
	if err := os.WriteFile(l.previousBinary(), []byte("previous working version"), 0o755); err != nil {
		t.Fatal(err)
	}
	entered, release := make(chan struct{}), make(chan struct{})
	saved := nativeExecutableLabel
	nativeExecutableLabel = func(_ context.Context, object, _ string) error {
		if object != source {
			return nil
		}
		captured, err := os.ReadFile(source)
		if err != nil {
			return err
		}
		close(entered)
		<-release // Startup opened the failed version; disk/policy work stalls.
		return replaceFile(source, captured, 0o755)
	}
	t.Cleanup(func() { nativeExecutableLabel = saved })
	repairDone := make(chan error, 1)
	go func() { repairDone <- l.restoreNativeExecutable(t.Context()) }()
	select {
	case <-entered:
	case err := <-repairDone:
		t.Fatalf("repair did not start: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("repair did not reach its native read")
	}
	if hardening.TryLock() {
		hardening.Unlock()
		close(release)
		<-repairDone
		t.Fatal("rollback can publish while startup repair holds stale bytes")
	}
	rollbackDone := make(chan error, 1)
	go func() { rollbackDone <- l.undoUpdate("blocked startup repair test") }()
	close(release)
	if err := <-repairDone; err != nil {
		t.Fatal(err)
	}
	if err := <-rollbackDone; !errors.Is(err, errUpdated) {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(source); string(raw) != "previous working version" {
		t.Fatalf("startup repair undid rollback: %q", raw)
	}
}
