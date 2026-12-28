//go:build integration

package acp

import (
	"bufio"
	"context"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"
)

// A killed VM agent takes its docker client with it, and the coding agent inside the container goes
// on. The next VM agent has to end it before it starts another one in the same files.
func TestEndPreviousContainerAgents(t *testing.T) {
	requireDockerAvailable(t)
	docker, err := exec.LookPath("docker")
	if err != nil {
		t.Fatal(err)
	}
	run := func(args ...string) string {
		t.Helper()
		out, err := exec.Command(docker, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("docker %s: %v: %s", strings.Join(args, " "), err, out)
		}
		return strings.TrimSpace(string(out))
	}
	container := run("run", "-d", "--rm", "--init", "alpine:3", "sleep", "3600")
	t.Cleanup(func() { _ = exec.Command(docker, "rm", "-f", container).Run() })
	running := func(what string) bool {
		t.Helper()
		return strings.Contains(run("exec", container, "ps", "-o", "args"), what)
	}
	// Not an agent's: a server the person started in their own terminal.
	run("exec", "-d", container, "sleep", "1001")

	// The agent ignores a polite request, and its tools cleared the environment that names them.
	agent, err := StartProcess(ProcessConfig{DockerExecutable: docker, ContainerID: container, AcpCommand: "sh",
		AcpArgs: []string{"-c", `trap '' TERM; env -i sleep 1002 & env -i setsid sleep 1003 & echo ready; while :; do sleep 1; done`}})
	if err != nil {
		t.Fatal(err)
	}
	if line, err := bufio.NewReader(agent.Stdout()).ReadString('\n'); err != nil || line != "ready\n" {
		t.Fatalf("the agent did not start: %q %v", line, err)
	}
	if err := syscall.Kill(-agent.cmd.Process.Pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	_ = agent.Wait()
	for _, want := range []string{"sleep 1001", "sleep 1002", "sleep 1003"} {
		if !running(want) {
			t.Fatalf("%q should have outlived the docker client", want)
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	ended, err := EndPreviousContainerAgents(ctx, docker, container, time.Second)
	if err != nil || ended < 4 {
		t.Fatalf("ended %d processes: %v", ended, err)
	}
	for _, gone := range []string{"trap", "sleep 1002", "sleep 1003"} {
		if running(gone) {
			t.Errorf("%q still runs", gone)
		}
	}
	if !running("sleep 1001") {
		t.Error("a process no agent owns was ended")
	}
	if ended, err := EndPreviousContainerAgents(ctx, docker, container, time.Second); err != nil || ended != 0 {
		t.Errorf("a second look ended %d processes: %v", ended, err)
	}
	run("rm", "-f", container)
	if _, err := EndPreviousContainerAgents(ctx, docker, container, time.Second); err == nil {
		t.Error("a container that cannot be looked into was reported clean")
	}
}

// Most repositories' devcontainers are neither privileged nor allowed to trace, and run the agent as
// an ordinary user. Root in such a container cannot read that user's environment, and the agent must
// still be found.
func TestEndPreviousContainerAgentsOfAnOrdinaryUser(t *testing.T) {
	requireDockerAvailable(t)
	docker, err := exec.LookPath("docker")
	if err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(docker, "run", "-d", "--rm", "--init", "--cap-drop", "SYS_PTRACE", "alpine:3", "sleep", "3600").CombinedOutput()
	if err != nil {
		t.Fatalf("docker run: %v: %s", err, out)
	}
	container := strings.TrimSpace(string(out))
	t.Cleanup(func() { _ = exec.Command(docker, "rm", "-f", container).Run() })

	agent, err := StartProcess(ProcessConfig{DockerExecutable: docker, ContainerID: container, ContainerUser: "1000:1000",
		AcpCommand: "sh", AcpArgs: []string{"-c", `echo ready; while :; do sleep 1; done`}})
	if err != nil {
		t.Fatal(err)
	}
	if line, err := bufio.NewReader(agent.Stdout()).ReadString('\n'); err != nil || line != "ready\n" {
		t.Fatalf("the agent did not start: %q %v", line, err)
	}
	if err := syscall.Kill(-agent.cmd.Process.Pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	_ = agent.Wait()

	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	ended, err := EndPreviousContainerAgents(ctx, docker, container, time.Second)
	if err != nil || ended == 0 {
		t.Fatalf("ended %d processes of an ordinary user's agent: %v", ended, err)
	}
	ps, err := exec.Command(docker, "exec", container, "ps", "-o", "user,args").CombinedOutput()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(ps), "while :") {
		t.Errorf("the agent still runs:\n%s", ps)
	}
}
