package server

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestEvictionDockerStopDoesNotPassTheNodeCredential enters through the real
// eviction stop path and records the environment the docker CLI received.
func TestEvictionDockerStopDoesNotPassTheNodeCredential(t *testing.T) {
	s := newEvictionTestServer()
	initializeEvictionTestStore(t, s)
	setupEvictionDocker(t, evictionTestContainerID)

	inner := os.Getenv("SAM_DOCKER_CLI_PATH")
	dir := t.TempDir()
	dump := filepath.Join(dir, "stop-env")
	wrapper := filepath.Join(dir, "docker")
	script := "#!/bin/sh\nif [ \"$1\" = stop ]; then env > \"" + dump + "\"; fi\nexec \"" + inner + "\" \"$@\"\n"
	if err := os.WriteFile(wrapper, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SAM_DOCKER_CLI_PATH", wrapper)
	t.Setenv("CALLBACK_TOKEN", "node-credential-must-not-reach-docker")
	t.Setenv("SAM_EVICTION_ENV_LIVENESS", "present")

	if err := s.stopEvictedWorkspaceContainer(context.Background(), evictionTargetFixture(s)); err != nil {
		t.Fatalf("stopEvictedWorkspaceContainer: %v", err)
	}

	raw, err := os.ReadFile(dump)
	if err != nil {
		t.Fatalf("docker stop was not run: %v", err)
	}
	env := string(raw)
	if !strings.Contains(env, "SAM_EVICTION_ENV_LIVENESS=present") {
		t.Fatalf("docker stop did not receive the ordinary environment")
	}
	if strings.Contains(env, "CALLBACK_TOKEN=") {
		t.Fatalf("docker stop received CALLBACK_TOKEN")
	}
}
