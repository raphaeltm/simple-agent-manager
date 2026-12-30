package machine

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestEveryNativeLifecycleRefusesLabelFailure(t *testing.T) {
	for _, operation := range []string{"install", "upgrade", "rollback", "startup"} {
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
				want := map[string]string{"upgrade": next, "rollback": l.previousBinary(), "startup": l.Binary()}[operation]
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
			case "rollback":
				err = l.undoUpdate("test")
			case "startup":
				err = run(l)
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
