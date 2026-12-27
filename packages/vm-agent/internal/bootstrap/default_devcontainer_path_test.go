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
name=$(basename "$folder")
: > "` + outDir + `/$name.started"
# Read the override only after every setup has written its own: the test
# releases this gate once both CLIs are running.
i=0
while [ ! -e "` + outDir + `/release" ]; do
  i=$((i+1)); [ "$i" -gt 1000 ] && exit 3
  sleep 0.01
done
cp "$override" "` + outDir + `/$name.json"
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
	}
	// Both CLIs have been invoked, so both setups have written their config before
	// either reads it: the interleaving a shared path loses, without timing.
	for _, id := range workspaces {
		waitForFile(t, filepath.Join(outDir, id+".started"))
	}
	if err := os.WriteFile(filepath.Join(outDir, "release"), nil, 0o644); err != nil {
		t.Fatalf("release fake devcontainer: %v", err)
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

func waitForFile(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("%s never appeared", path)
}

func TestRemoveDefaultDevcontainerConfigFromHostRemovesOnlyThatWorkspace(t *testing.T) {
	base := filepath.Join(t.TempDir(), "default-devcontainer.json")
	mine := defaultDevcontainerConfigPath(base, "ws-a")
	other := defaultDevcontainerConfigPath(base, "ws-b")
	for _, path := range []string{base, mine, other} {
		if err := os.WriteFile(path, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	if err := RemoveDefaultDevcontainerConfigFromHost(base, "ws-a"); err != nil {
		t.Fatalf("remove: %v", err)
	}
	if _, err := os.Stat(mine); !os.IsNotExist(err) {
		t.Fatalf("ws-a config still present: %v", err)
	}
	for _, kept := range []string{base, other} {
		if _, err := os.Stat(kept); err != nil {
			t.Fatalf("%s was removed: %v", kept, err)
		}
	}
	// A second delete and an ID that sanitizes to nothing are both no-ops.
	if err := RemoveDefaultDevcontainerConfigFromHost(base, "ws-a"); err != nil {
		t.Fatalf("second remove: %v", err)
	}
	if err := RemoveDefaultDevcontainerConfigFromHost(base, "../"); err != nil {
		t.Fatalf("empty-id remove: %v", err)
	}
	if _, err := os.Stat(base); err != nil {
		t.Fatalf("shared configured path was removed: %v", err)
	}
}
