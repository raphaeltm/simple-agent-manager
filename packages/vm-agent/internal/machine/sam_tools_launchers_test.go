package machine

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/samtools"
)

// fakeContainerTools puts a docker and an nsenter on PATH. docker answers the container's PID with
// first, and with then on every later inspection; nsenter fails when routeFails.
func fakeContainerTools(t *testing.T, first, then int, routeFails bool) (calls func() string) {
	bin := t.TempDir()
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	log, count := filepath.Join(bin, "calls"), filepath.Join(bin, "inspections")
	docker := `#!/bin/sh
echo "docker $*" >> ` + log + `
case "$*" in
  *SecurityOptions*) printf '%s\n' "${SAM_TEST_DOCKER_INFO:-[\"name=seccomp,profile=builtin\"]}" ;;
  *State.Pid*)
    if [ -f ` + count + ` ]; then echo ` + strconv.Itoa(then) + `; else touch ` + count + `; echo ` + strconv.Itoa(first) + `; fi ;;
  *SandboxKey*) echo /run/docker/netns/abc ;;
  *ProcessLabel*)
    [ "$SAM_TEST_LABEL_READ_FAIL" != 1 ] || exit 1
    printf '%s\n' "$SAM_TEST_SLOT_LABEL" ;;
  port*) echo 127.0.0.1:40000 ;;
esac
exit 0
`
	route := "exit 0"
	if routeFails {
		route = "echo no route >&2; exit 1"
	}
	nsenter := "#!/bin/sh\necho \"nsenter $*\" >> " + log + "\n" + route + "\n"
	for name, script := range map[string]string{"docker": docker, "nsenter": nsenter} {
		if err := os.WriteFile(filepath.Join(bin, name), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return func() string {
		out, _ := os.ReadFile(log)
		return string(out)
	}
}

// A start closes the SAM tools listeners it opened when it fails afterwards: when the container's
// first process is no longer the one whose network they were opened in (its PID could now belong to
// another process), and when a later step fails. A start that succeeds leaves them open.
func TestAFailedStartClosesTheListenersItOpened(t *testing.T) {
	self, other := os.Getpid(), os.Getppid()
	layout, _ := executableFixture(t)
	for _, c := range []struct {
		name        string
		then        int
		routeFails  bool
		fails       bool
		reachesStep bool
	}{
		{name: "container changed", then: other, fails: true},
		{name: "metadata route fails", then: self, routeFails: true, fails: true, reachesStep: true},
		{name: "start succeeds", then: self, reachesStep: true},
	} {
		t.Run(c.name, func(t *testing.T) {
			calls := fakeContainerTools(t, self, c.then, c.routeFails)
			opened, closed := 0, 0
			spec := testSpec(layout)
			spec.Network = func(samtools.ContainerNamespace) func() {
				opened++
				return func() { closed++ }
			}
			address, err := containerLauncher{layout: layout}.Start(context.Background(), spec)
			if (err != nil) != c.fails {
				t.Fatalf("start: %q, %v", address, err)
			}
			if c.name == "container changed" && !errors.Is(err, samtools.ErrContainerChanged) {
				t.Fatalf("a changed container: %v", err)
			}
			if opened != 1 {
				t.Fatalf("listeners opened %d times", opened)
			}
			if want := map[bool]int{true: 1, false: 0}[c.fails]; closed != want {
				t.Fatalf("listeners closed %d times, want %d", closed, want)
			}
			if strings.Contains(calls(), "nsenter") != c.reachesStep {
				t.Fatalf("metadata route step reached: %v\n%s", !c.reachesStep, calls())
			}
		})
	}
}
