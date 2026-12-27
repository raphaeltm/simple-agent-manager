package acp

import (
	"io"
	"os/exec"
	"strings"
	"testing"
)

// The coding agent is started from the VM agent's own process on Instant and
// own-machine hosts. It must not inherit the agent's control-plane credential,
// while still getting the rest of the agent's environment and its managed env.
func TestStartLocalProcessDoesNotPassControlPlaneCredentials(t *testing.T) {
	envCommand, err := exec.LookPath("env")
	if err != nil {
		t.Fatalf("find env command: %v", err)
	}
	const credential = "fake-node-credential-for-child-env-tests"
	t.Setenv("CALLBACK_TOKEN", credential)
	t.Setenv("CALLBACK_TOKEN_FILE", "/fake/path")
	t.Setenv("BOOTSTRAP_TOKEN", credential)
	t.Setenv("SAM_CHILD_ENV_LIVENESS", "present")

	proc, err := StartLocalProcess(ProcessConfig{
		AcpCommand: envCommand,
		EnvVars:    []string{"SAM_MANAGED=1"},
	})
	if err != nil {
		t.Fatalf("StartLocalProcess returned error: %v", err)
	}
	output, err := io.ReadAll(proc.Stdout())
	if err != nil {
		t.Fatalf("read child environment: %v", err)
	}
	if err := proc.Wait(); err != nil {
		t.Fatalf("wait for env process: %v", err)
	}
	env := string(output)
	if !strings.Contains(env, "SAM_CHILD_ENV_LIVENESS=present") || !strings.Contains(env, "SAM_MANAGED=1") {
		t.Fatalf("agent process lost its ordinary or managed environment (%d bytes)", len(env))
	}
	for _, name := range []string{"CALLBACK_TOKEN=", "CALLBACK_TOKEN_FILE=", "BOOTSTRAP_TOKEN="} {
		for _, line := range strings.Split(env, "\n") {
			if strings.HasPrefix(line, name) {
				t.Fatalf("agent process inherited %s", strings.TrimSuffix(name, "="))
			}
		}
	}
	if strings.Contains(env, credential) {
		t.Fatal("agent process inherited the control-plane credential value")
	}
}
