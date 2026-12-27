package publish

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
)

// Build commands run with the workspace's compose project; compose and build
// hooks can read the environment they are given. The VM agent's credential
// must not be in it.
func TestBuildCommandsDoNotPassControlPlaneCredentials(t *testing.T) {
	const credential = "fake-node-credential-for-child-env-tests"
	t.Setenv("CALLBACK_TOKEN", credential)
	t.Setenv("BOOTSTRAP_TOKEN", credential)
	t.Setenv("SAM_CHILD_ENV_LIVENESS", "present")

	result, err := runCommand(context.Background(), "", map[string]string{"BUILD_SETTING": "kept"}, "env")
	if err != nil {
		t.Fatalf("runCommand: %v", err)
	}
	env := string(result.Stdout)
	if !strings.Contains(env, "SAM_CHILD_ENV_LIVENESS=present") || !strings.Contains(env, "BUILD_SETTING=kept") {
		t.Fatal("build command lost its environment")
	}
	if strings.Contains(env, credential) || strings.Contains(env, "CALLBACK_TOKEN=") {
		t.Fatal("build command inherited the control-plane credential")
	}
}

// With no build settings the command must still get an explicit, filtered environment
// (a nil Env would inherit the credential), and PWD must name its working directory.
func TestBuildCommandWithoutSettingsDoesNotPassControlPlaneCredentials(t *testing.T) {
	const credential = "fake-node-credential-for-child-env-tests"
	t.Setenv("CALLBACK_TOKEN", credential)
	t.Setenv("SAM_CHILD_ENV_LIVENESS", "present")
	t.Setenv("PWD", "/somewhere-else")
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	result, err := runCommand(context.Background(), dir, nil, "env")
	if err != nil {
		t.Fatalf("runCommand: %v", err)
	}
	env := string(result.Stdout)
	if !strings.Contains(env, "SAM_CHILD_ENV_LIVENESS=present") {
		t.Fatal("build command lost its environment")
	}
	if strings.Contains(env, "CALLBACK_TOKEN=") {
		t.Fatal("build command inherited the control-plane credential")
	}
	if !strings.Contains(env, "PWD="+dir+"\n") {
		t.Fatalf("build command PWD does not name its directory %s", dir)
	}
}
