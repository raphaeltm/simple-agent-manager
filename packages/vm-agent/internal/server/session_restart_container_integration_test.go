//go:build integration

package server

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// containerAgent is a coding agent in the middle of a tool call: from its first prompt on it writes to
// the worktree without looking at its input again, so it does not notice that its VM agent is gone.
const containerAgent = `#!/bin/sh
[ "$1" = --version ] && { echo %s; exit; }
echo "start $$" >> /work/log
while IFS= read -r line; do
 id=$(printf '%%s' "$line" | grep -o '"id":[0-9]*' | head -n 1)
 case $line in
 *'"method":"initialize"'*) result='{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}' ;;
 *'"method":"session/new"'*) result='{"sessionId":"container-session"}' ;;
 *'"method":"session/load"'*) echo "load $$" >> /work/log; result='{}' ;;
 *'"method":"session/prompt"'*)
  case $line in *begin*) while :; do echo "work $$" >> /work/log; sleep 0.1; done ;; esac
  result='{"stopReason":"end_turn"}' ;;
 *) [ -n "$id" ] || continue; result='{}' ;;
 esac
 printf '{"jsonrpc":"2.0",%%s,"result":%%s}\n' "$id" "$result"
done
`

// containerLabel names the containers of this VM only.
func (vm *rentedVM) containerLabel() string {
	return "sam.test." + filepath.Base(filepath.Dir(vm.dir))
}

// startContainerAgent is startAgent for an agent that reaches its coding agents through Docker, as on
// a real rented VM.
func (vm *rentedVM) startContainerAgent() *Server {
	s := vm.startAgent("")
	s.acpConfig.ProcessLauncher = nil
	s.config.ContainerMode, s.config.ContainerLabelKey = true, vm.containerLabel()
	return s
}

// TestContainerAgentProcess is the VM agent that TestAKilledAgentLeavesNoSecondCodingAgent kills.
func TestContainerAgentProcess(t *testing.T) {
	dir, controlURL := os.Getenv("SAM_TEST_RENTED_VM"), os.Getenv("SAM_TEST_RENTED_VM_CONTROL")
	if dir == "" {
		t.Skip("runs as a child process only")
	}
	vm := &rentedVM{t: t, dir: dir, control: &httptest.Server{URL: controlURL}}
	vm.startChat(vm.startContainerAgent(), "session")
	select {}
}

// A coding agent in a container goes on working when its VM agent is killed. The next VM agent brings
// the chat back in the same worktree, and at no moment may two of them work there.
func TestAKilledAgentLeavesNoSecondCodingAgent(t *testing.T) {
	docker, err := exec.LookPath("docker")
	if err != nil {
		t.Fatal(err)
	}
	vm := newRentedVM(t)
	run := func(args ...string) string {
		t.Helper()
		out, err := exec.Command(docker, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("docker %s: %v: %s", args[0], err, out)
		}
		return string(out)
	}
	// The id is read from standard output alone: a pull of the image writes its progress to
	// standard error.
	start := exec.Command(docker, "run", "-d", "--rm", "--init", "--label", vm.containerLabel()+"=/workspace/ws", "debian:bookworm-slim", "sleep", "3600")
	var stderr strings.Builder
	start.Stderr = &stderr
	started, err := start.Output()
	if err != nil {
		t.Fatalf("docker run: %v: %s", err, stderr.String())
	}
	container := strings.TrimSpace(string(started))
	t.Cleanup(func() { _ = exec.Command(docker, "rm", "-f", container).Run() })
	run("exec", container, "mkdir", "-p", "/work", "/workspaces/repo")
	bin := t.TempDir()
	installACPAdapterFixtureShims(t, bin)
	version, err := exec.Command(filepath.Join(bin, "claude-agent-acp"), "--version").Output()
	if err != nil {
		t.Fatal(err)
	}
	agent := fmt.Sprintf(containerAgent, strings.TrimSpace(string(version)))
	if err := os.WriteFile(filepath.Join(bin, "claude-agent-acp"), []byte(agent), 0o700); err != nil {
		t.Fatal(err)
	}
	run("cp", bin+"/.", container+":/usr/local/bin/")
	log := func() string { return run("exec", container, "sh", "-c", "cat /work/log 2>/dev/null || true") }

	before := exec.Command(os.Args[0], "-test.run=^TestContainerAgentProcess$", "-test.v")
	before.Env = append(os.Environ(), "SAM_TEST_RENTED_VM="+vm.dir, "SAM_TEST_RENTED_VM_CONTROL="+vm.control.URL)
	before.Stdout, before.Stderr = os.Stderr, os.Stderr
	if err := before.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = before.Process.Kill() })
	waitUpTo(t, time.Minute, func() bool { return strings.Contains(log(), "work ") }, "the chat to work")
	killWithDescendants(t, before.Process.Pid)
	_ = before.Wait()
	old := strings.TrimPrefix(strings.SplitN(log(), "\n", 2)[0], "start ")
	lines := strings.Count(log(), "\n")
	waitUpTo(t, 5*time.Second, func() bool { return strings.Count(log(), "\n") > lines }, "the coding agent to outlive its VM agent")

	after := vm.startContainerAgent()
	after.ResumeRememberedSessions()
	waitUpTo(t, time.Minute, func() bool { return vm.listed(after, "session") == "ready" }, "the chat to come back")
	if code := vm.prompt(after, "session", "next"); code != http.StatusAccepted {
		t.Fatalf("prompt after the restart: %d", code)
	}
	waitUpTo(t, 20*time.Second, vm.answered(after, "session", "next"), "the answer")

	// Sleep and saving look the container up this way.
	if found, _, _, err := after.resolveContainerForWorkspace("ws"); err != nil || !strings.HasPrefix(container, found) {
		t.Errorf("the workspace that came back cannot be put to sleep: %q %v", found, err)
	}

	_, since, found := strings.Cut(strings.TrimPrefix(log(), "start "+old), "start ")
	if !found || !strings.Contains(since, "load ") {
		t.Fatalf("no new coding agent opened the conversation again:\n%s", since)
	}
	if strings.Contains(since, "work "+old+"\n") {
		t.Error("the old coding agent still worked in the files when the new one had started")
	}
	waitForResumes(t, after) // the report is sent after the chat is back
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if len(vm.settled) != 1 || vm.settled[0].CutOffTurn == 0 {
		t.Errorf("SAM was not told that a turn was cut off: %+v", vm.settled)
	}
}

func waitUpTo(t *testing.T, limit time.Duration, done func() bool, what string) {
	t.Helper()
	for deadline := time.Now().Add(limit); !done(); time.Sleep(100 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("waited %s for %s", limit, what)
		}
	}
}

// killWithDescendants does what systemd does to the unit: nothing of the VM agent is left on the host.
func killWithDescendants(t *testing.T, pid int) {
	t.Helper()
	children, _ := exec.Command("pgrep", "-P", strconv.Itoa(pid)).Output()
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Errorf("kill %d: %v", pid, err)
	}
	for _, child := range strings.Fields(string(children)) {
		if id, err := strconv.Atoi(child); err == nil {
			killWithDescendants(t, id)
		}
	}
}
