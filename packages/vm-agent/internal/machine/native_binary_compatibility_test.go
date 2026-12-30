package machine

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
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
inspect) printf '42\n' ;;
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
			})
		}
	}
}
