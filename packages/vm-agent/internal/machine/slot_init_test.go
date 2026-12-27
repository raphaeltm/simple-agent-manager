package machine

import (
	"bufio"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

const slotInitHelperEnv = "SAM_SLOT_INIT_HELPER_SCRIPT"

// TestSlotInitHelper is not a test: the tests below run the test binary again with this as the
// only test, so that runSlotInit runs as its own process, as it does as a slot's process 1.
func TestSlotInitHelper(t *testing.T) {
	script := os.Getenv(slotInitHelperEnv)
	if script == "" {
		t.Skip("helper process only")
	}
	os.Exit(runSlotInit([]string{"/bin/sh", "-c", script}))
}

func startSlotInit(t *testing.T, script string) (*exec.Cmd, *bufio.Scanner) {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("process 1 hardening is Linux only")
	}
	if os.Geteuid() == 0 {
		t.Skip("root reads every process's environment; the slot runs as an ordinary user")
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestSlotInitHelper$")
	cmd.Env = append(os.Environ(), slotInitHelperEnv+"="+script, "SLOT_SECRET_PROBE=probe-value")
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	return cmd, bufio.NewScanner(out)
}

func exitCode(t *testing.T, cmd *exec.Cmd) int {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		if err == nil {
			return 0
		}
		if exit, ok := err.(*exec.ExitError); ok {
			return exit.ExitCode()
		}
		t.Fatalf("slot init: %v", err)
	case <-time.After(15 * time.Second):
		t.Fatal("slot init did not end")
	}
	return -1
}

// The agent still receives the slot's credential, but nothing it starts can read it back from
// process 1, which is where Docker put it.
func TestSlotInitKeepsItsEnvironmentFromTheWorkspace(t *testing.T) {
	cmd, out := startSlotInit(t, `
echo "agent_has_credential=$([ -n "$SLOT_SECRET_PROBE" ] && echo yes || echo no)"
if tr '\0' '\n' < /proc/$PPID/environ 2>/dev/null | grep -q '^SLOT_SECRET_PROBE='; then
  echo init_environ=readable
else
  echo init_environ=unreadable
fi
(sleep 0.2; exit 0) &
exit 7`)
	var lines []string
	for out.Scan() {
		lines = append(lines, strings.TrimSpace(out.Text()))
	}
	got := strings.Join(lines, "\n")
	if !strings.Contains(got, "agent_has_credential=yes") {
		t.Fatalf("the agent must still get the slot's credential; output:\n%s", got)
	}
	if !strings.Contains(got, "init_environ=unreadable") {
		t.Fatalf("a workspace process read the credential from process 1; output:\n%s", got)
	}
	if code := exitCode(t, cmd); code != 7 {
		t.Fatalf("slot init exit code = %d, want the agent's 7", code)
	}
}

// docker stop signals process 1, which passes the signal to the agent.
func TestSlotInitPassesSignalsToTheAgent(t *testing.T) {
	cmd, out := startSlotInit(t, `trap 'exit 9' TERM; echo ready; while :; do sleep 0.1; done`)
	if !out.Scan() || strings.TrimSpace(out.Text()) != "ready" {
		t.Fatalf("agent did not start: %q", out.Text())
	}
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if code := exitCode(t, cmd); code != 9 {
		t.Fatalf("slot init exit code = %d, want 9 from the agent's TERM handler", code)
	}
}
