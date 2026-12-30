package machine

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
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
