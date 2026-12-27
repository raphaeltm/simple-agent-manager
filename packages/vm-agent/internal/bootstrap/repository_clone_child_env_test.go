package bootstrap

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The VM clone runs git with an extra environment for the clone URL. That git and
// everything it starts (hooks, credential helpers) must not receive the node's
// control-plane credential. Driven through the real clone step (ensureRepositoryReady);
// a post-checkout hook from a git template (GIT_TEMPLATE_DIR) records the environment git passes on.
func TestVMCloneGitDoesNotReceiveControlPlaneCredentials(t *testing.T) {
	const credential = "fake-node-credential-for-clone-env-test"
	t.Setenv("CALLBACK_TOKEN", credential)
	t.Setenv("CALLBACK_TOKEN_FILE", "/fake/path/for/clone-env-test")

	dir := t.TempDir()
	envFile := filepath.Join(dir, "hook-env.txt")
	hooks := filepath.Join(dir, "template", "hooks")
	if err := os.MkdirAll(hooks, 0o755); err != nil {
		t.Fatal(err)
	}
	hook := "#!/bin/sh\nenv > '" + envFile + "'\n"
	if err := os.WriteFile(filepath.Join(hooks, "post-checkout"), []byte(hook), 0o755); err != nil {
		t.Fatal(err)
	}
	remote := newPrivateGitServer(t, true)
	// After the fixture, which sets its own git environment.
	template := filepath.Join(dir, "template")
	t.Setenv("GIT_TEMPLATE_DIR", template)
	workspace := filepath.Join(t.TempDir(), "workspace")
	if err := remote.clone(t, workspace, "main", "main"); err != nil {
		t.Fatal(err)
	}

	raw, err := os.ReadFile(envFile)
	if err != nil {
		t.Fatalf("the clone ran no post-checkout hook, so the test observed nothing: %v", err)
	}
	env := string(raw)
	// Liveness: the hook saw the variables this test set, so it reports git's real environment.
	if !strings.Contains(env, "GIT_TEMPLATE_DIR="+template) {
		t.Fatalf("hook environment lacks GIT_TEMPLATE_DIR; got %d bytes", len(env))
	}
	for _, line := range strings.Split(env, "\n") {
		if strings.HasPrefix(line, "CALLBACK_TOKEN=") || strings.HasPrefix(line, "CALLBACK_TOKEN_FILE=") || strings.Contains(line, credential) {
			t.Fatalf("clone git passed a control-plane variable to its children: %s", strings.SplitN(line, "=", 2)[0])
		}
	}
}
