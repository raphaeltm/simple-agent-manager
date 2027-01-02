//go:build linux

package bootstrap

import (
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// Serve a local Git repository over dumb HTTP so the normal clone path runs.
func newOrdinaryCheckoutFixture(t *testing.T, files map[string]string) *config.Config {
	t.Helper()
	// Isolate all fixture Git commands, including later calls in the test, from
	// repository-selection and configuration overrides inherited by the runner.
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		if strings.HasPrefix(name, "GIT_") {
			t.Setenv(name, "") // Register restoration for the entire test scope.
			if err := os.Unsetenv(name); err != nil {
				t.Fatal(err)
			}
		}
	}
	base := sharedTempDir(t, 0755)
	origin := filepath.Join(base, "repo.git")
	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = base
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v: %v: %s", args, err, out)
		}
	}
	git("init", "-b", "main", "src")
	for name, data := range files {
		path := filepath.Join(base, "src", name)
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(data), 0644); err != nil {
			t.Fatal(err)
		}
	}
	git("-C", "src", "add", ".")
	git("-C", "src", "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-m", "fixture")
	git("clone", "--bare", "src", origin)
	git("-C", origin, "update-server-info")
	server := httptest.NewServer(http.FileServer(http.Dir(base)))
	t.Cleanup(server.Close)
	dir := filepath.Join(base, "checkout")
	if err := os.Mkdir(dir, 0755); err != nil {
		t.Fatal(err)
	}
	return &config.Config{
		WorkspaceID: filepath.Base(base), Repository: "example/repo", CloneURL: server.URL + "/repo.git",
		WorkspaceDir: dir, ContainerMode: true, ContainerLabelKey: "devcontainer.local_folder",
		ContainerLabelValue: dir, ContainerWorkDir: "/workspaces/repo", DevcontainerBuildTimeout: 5 * time.Minute,
		DefaultDevcontainerConfigPath: filepath.Join(base, "default-devcontainer.json"),
	}
}
