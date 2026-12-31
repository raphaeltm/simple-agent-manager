package machine

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestExistingExecutablePathsFollowDockerSELinuxMode(t *testing.T) {
	for _, kind := range []string{"group-writable parent", "symlinked parent"} {
		for _, enabled := range []bool{false, true} {
			t.Run(kind+"/selinux="+strconv.FormatBool(enabled), func(t *testing.T) {
				base, err := filepath.EvalSymlinks(t.TempDir())
				if err != nil {
					t.Fatal(err)
				}
				parent := filepath.Join(base, "opt")
				if kind == "symlinked parent" {
					real := filepath.Join(base, "disk")
					if err := os.Mkdir(real, 0o755); err != nil {
						t.Fatal(err)
					}
					if err := os.Symlink(real, parent); err != nil {
						t.Fatal(err)
					}
				} else {
					if err := os.Mkdir(parent, 0o755); err != nil {
						t.Fatal(err)
					}
					if err := os.Chmod(parent, 0o775); err != nil {
						t.Fatal(err)
					}
				}
				l := Layout{Root: filepath.Join(parent, "sam")}
				if err := l.create(); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(l.Binary(), []byte("existing native executable"), 0o755); err != nil {
					t.Fatal(err)
				}
				bin, log := filepath.Join(base, "commands"), filepath.Join(base, "runs")
				if err := os.Mkdir(bin, 0o755); err != nil {
					t.Fatal(err)
				}
				// These are external-boundary fakes. Start and warmShared themselves
				// run unchanged, including Docker mode admission and mount arguments.
				docker := `#!/bin/sh
case "$1" in
info) printf '%s\n' "$SAM_TEST_DOCKER_INFO" ;;
inspect) case "$*" in *SandboxKey*) echo /run/docker/netns/abc ;; *) echo 42 ;; esac ;;
port) printf '127.0.0.1:12345\n' ;;
run) printf '%s\n' "$@" >> "$SAM_TEST_RUNS" ;;
rm|network) ;;
*) exit 7 ;;
esac
`
				for name, script := range map[string]string{"docker": docker, "nsenter": "#!/bin/sh\nexit 0\n"} {
					if err := os.WriteFile(filepath.Join(bin, name), []byte(script), 0o755); err != nil {
						t.Fatal(err)
					}
				}
				t.Setenv("PATH", bin)
				t.Setenv("SAM_TEST_RUNS", log)
				options := `[]`
				if enabled {
					options = `["name=selinux","name=seccomp,profile=builtin"]`
				}
				t.Setenv("SAM_TEST_DOCKER_INFO", options)
				c := containerLauncher{layout: l, selinux: enabled}
				_, startErr := c.Start(t.Context(), testSpec(l))
				warmErr := c.warmShared(t.Context(), "https://api.example.test")
				for operation, err := range map[string]error{"chat": startErr, "warm": warmErr} {
					if enabled {
						if err == nil || !strings.Contains(err.Error(), strconv.Quote(parent)) || !strings.Contains(err.Error(), "machine owner") {
							t.Errorf("%s must refuse the exact unsafe parent with an owner action: %v", operation, err)
						}
					} else if err != nil {
						t.Errorf("existing non-SELinux %s refused its working path: %v", operation, err)
					}
				}
				raw, _ := os.ReadFile(log)
				if enabled && len(raw) != 0 {
					t.Fatal("unsafe SELinux path reached Docker run")
				}
				if !enabled && strings.Count(string(raw), l.Binary()+":"+l.Binary()+":ro\n") != 2 {
					t.Fatalf("chat and warm did not use the legacy read-only mount: %s", raw)
				}
				if _, err := os.Stat(filepath.Dir(l.containerBinary())); !os.IsNotExist(err) {
					t.Fatalf("compatibility path created a copy directory: %v", err)
				}
				if raw, _ := os.ReadFile(l.Binary()); string(raw) != "existing native executable" {
					t.Fatal("compatibility path changed native bytes")
				}
				// Force the host-SELinux branch, even on a non-SELinux test host.
				// Native publication must remain guarded in BOTH admitted Docker modes.
				ops, _ := fakeNativePolicy(t)
				assertNativeRefusalRenewals(t, l, func(ctx context.Context, path, final string) error {
					return applyNativeExecutableLabel(ctx, path, final, ops)
				})
			})
		}
	}
}

func assertNativeRefusalRenewals(t *testing.T, l Layout, repair func(context.Context, string, string) error) {
	t.Helper()
	r := newRigAt(t, &stubLauncher{}, l)
	if err := os.WriteFile(l.previousBinary(), []byte("previous native version"), 0o755); err != nil {
		t.Fatal(err)
	}
	before, _ := os.Stat(l.Binary())
	previous, _ := os.Stat(l.previousBinary())
	bytesBefore, _ := os.ReadFile(l.Binary())
	saved := nativeExecutableLabel
	nativeExecutableLabel = repair
	t.Cleanup(func() { nativeExecutableLabel = saved })
	attempt := func(version string) error {
		r.sam.files = map[string]string{"/api/agent/download": "#!/bin/sh\necho " + version + "\n"}
		changed, err := update(t.Context(), l, r.slots.cp, wanted{AgentRelease: version})
		if changed {
			t.Fatal("refused native update requested a restart")
		}
		return err
	}
	if err := attempt("new"); err == nil {
		t.Fatal("native publication did not refuse")
	}
	if !l.failedLately("new") || len(r.sam.calls("/api/agent/download")) != 1 {
		t.Fatal("native refusal was not recorded after its first download")
	}
	if err := attempt("new"); err != nil || len(r.sam.calls("/api/agent/download")) != 1 {
		t.Fatalf("next renewal downloads the refused version again: %v", err)
	}
	if err := attempt("another"); err == nil || len(r.sam.calls("/api/agent/download")) != 2 {
		t.Fatalf("refusal suppressed a different version: %v", err)
	}
	if err := writeJSONFile(l.trialFile(), trial{Version: "new", FailedAt: time.Now().Add(-trialPause)}); err != nil {
		t.Fatal(err)
	}
	if err := attempt("new"); err == nil || len(r.sam.calls("/api/agent/download")) != 3 {
		t.Fatalf("expired refusal did not allow a retry: %v", err)
	}
	after, _ := os.Stat(l.Binary())
	previousAfter, _ := os.Stat(l.previousBinary())
	bytesAfter, _ := os.ReadFile(l.Binary())
	previousBytes, _ := os.ReadFile(l.previousBinary())
	if !os.SameFile(before, after) || !os.SameFile(previous, previousAfter) || string(bytesBefore) != string(bytesAfter) || string(previousBytes) != "previous native version" {
		t.Fatal("refused update changed native or fallback inode/bytes")
	}
}

func TestNativePolicyRefusalsBackOffAtBothPublicationChecks(t *testing.T) {
	for _, stage := range []string{"next", "installed"} {
		t.Run(stage, func(t *testing.T) {
			l, _ := executableFixture(t)
			ops, _ := fakeNativePolicy(t)
			ops.policy = func(context.Context, string) (string, error) {
				return "", errors.New("test: installed policy unavailable")
			}
			assertNativeRefusalRenewals(t, l, func(ctx context.Context, path, final string) error {
				if stage == "installed" && path != l.Binary() {
					return nil // This staged executable already passed its native check.
				}
				return applyNativeExecutableLabel(ctx, path, final, ops)
			})
		})
	}
}

func TestNativeRefusalRecordFailureRemainsObservable(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	if err := os.WriteFile(r.layout.Binary(), []byte("working native version"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(r.layout.trialFile(), 0o700); err != nil {
		t.Fatal(err)
	}
	refused := errors.New("test: native repair refused")
	saved := nativeExecutableLabel
	nativeExecutableLabel = func(context.Context, string, string) error { return refused }
	t.Cleanup(func() { nativeExecutableLabel = saved })
	r.sam.files = map[string]string{"/api/agent/download": "#!/bin/sh\necho new\n"}
	changed, err := update(t.Context(), r.layout, r.slots.cp, wanted{AgentRelease: "new"})
	var fileError *os.LinkError
	if changed || !errors.Is(err, refused) || !errors.As(err, &fileError) || fileError.New != r.layout.trialFile() {
		t.Fatalf("refusal or failed retry suppression was hidden: changed=%v err=%v", changed, err)
	}
	if raw, _ := os.ReadFile(r.layout.Binary()); string(raw) != "working native version" {
		t.Fatal("failed refusal record changed native bytes")
	}
}
