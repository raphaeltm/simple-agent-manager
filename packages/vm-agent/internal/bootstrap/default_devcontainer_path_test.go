package bootstrap

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

func TestDefaultDevcontainerConfigPathForIsPerWorkspace(t *testing.T) {
	t.Parallel()
	base := filepath.Join(t.TempDir(), "sam", "default-devcontainer.json")
	cases := []struct {
		name        string
		workspaceID string
		want        string
	}{
		{"workspace id", "01MATTT0PMSMJQYZ1R8AQPGN48", strings.TrimSuffix(base, ".json") + "-01MATTT0PMSMJQYZ1R8AQPGN48.json"},
		{"no workspace id keeps the configured path", "", base},
		{"separators and parent references are dropped", "../ws/a b", strings.TrimSuffix(base, ".json") + "-wsab.json"},
		{"only unsafe characters keeps the configured path", "../", base},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := defaultDevcontainerConfigPathFor(&config.Config{DefaultDevcontainerConfigPath: base, WorkspaceID: tc.workspaceID})
			if got != tc.want {
				t.Fatalf("defaultDevcontainerConfigPathFor(%q) = %q, want %q", tc.workspaceID, got, tc.want)
			}
			if filepath.Dir(got) != filepath.Dir(base) {
				t.Fatalf("path %q left the configured directory %q", got, filepath.Dir(base))
			}
		})
	}
}

// Two lightweight setups on one node run at the same time now that they skip the
// build slot. The fake devcontainer CLI reads its --override-config only after a
// delay, so with one shared config file the first setup would read the second
// one's volume and credential helper.
func TestConcurrentLightweightSetupsEachReadTheirOwnConfig(t *testing.T) {
	binDir := t.TempDir()
	outDir := t.TempDir()
	script := `#!/bin/sh
folder=""
override=""
while [ $# -gt 0 ]; do
  case "$1" in
    --workspace-folder) folder="$2"; shift 2 ;;
    --override-config) override="$2"; shift 2 ;;
    *) shift ;;
  esac
done
sleep 0.3
cp "$override" "` + outDir + `/$(basename "$folder").json"
`
	if err := os.WriteFile(filepath.Join(binDir, "devcontainer"), []byte(script), 0o755); err != nil {
		t.Fatalf("write fake devcontainer: %v", err)
	}
	t.Setenv("PATH", binDir+":"+os.Getenv("PATH"))

	configPath := filepath.Join(t.TempDir(), "sam", "default-devcontainer.json")
	workspaces := []string{"ws-a", "ws-b"}
	var wg sync.WaitGroup
	errs := make([]error, len(workspaces))
	for i, id := range workspaces {
		wg.Add(1)
		go func(i int, id string) {
			defer wg.Done()
			cfg := &config.Config{
				WorkspaceID:                   id,
				WorkspaceDir:                  "/workspace/" + id,
				Repository:                    "owner/repo",
				DefaultDevcontainerConfigPath: configPath,
			}
			_, errs[i] = runLightweightDevcontainerWithDefault(context.Background(), cfg, "sam-"+id, "/tmp/git-credential-sam-"+id)
		}(i, id)
		if i == 0 {
			// Let the first setup write its config before the second one starts, the
			// interleaving that a shared path loses.
			// Wait on the directory, not a path derived from the code under test.
			waitForAnyFile(t, filepath.Dir(configPath))
		}
	}
	wg.Wait()

	for i, id := range workspaces {
		if errs[i] != nil {
			t.Fatalf("setup %s: %v", id, errs[i])
		}
		data, err := os.ReadFile(filepath.Join(outDir, id+".json"))
		if err != nil {
			t.Fatalf("setup %s: devcontainer up never read a config: %v", id, err)
		}
		got := string(data)
		if !strings.Contains(got, "source=sam-"+id+",") || !strings.Contains(got, "git-credential-sam-"+id) {
			t.Fatalf("setup %s started with another workspace's config:\n%s", id, got)
		}
		for _, other := range workspaces {
			if other != id && strings.Contains(got, "sam-"+other) {
				t.Fatalf("setup %s config names workspace %s:\n%s", id, other, got)
			}
		}
	}
}

func waitForAnyFile(t *testing.T, dir string) {
	t.Helper()
	for i := 0; i < 200; i++ {
		if entries, err := os.ReadDir(dir); err == nil && len(entries) > 0 {
			return
		}
		sleepBriefly()
	}
	t.Fatalf("no config was written in %s", dir)
}

func sleepBriefly() { time.Sleep(10 * time.Millisecond) }
