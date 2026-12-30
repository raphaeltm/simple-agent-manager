package server

import (
	"archive/tar"
	"io"
	"os"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

func TestSnapshotClaudeInstallDoesNotConsumeStateBudget(t *testing.T) {
	const limit = 8192
	for _, runtime := range []string{"standalone", "container"} {
		t.Run(runtime, func(t *testing.T) {
			home := t.TempDir()
			writeHomeFile(t, home, ".local/share/claude/versions/2.1.281", strings.Repeat("x", limit*2))
			state := map[string]string{
				".claude/projects/project/transcript.jsonl": "remember the user's work\n",
				".local/share/claude/notes.txt":             "retain non-install state",
				".local/share/claude/versions-backup/note":  "retain prefix neighbors",
				"notes.txt": "user work",
			}
			for path, body := range state {
				writeHomeFile(t, home, path, body)
			}
			var source snapshotHomeSource = localTestHome(home)
			if runtime == "container" {
				isolateStartupSnapshotHome(t, home)
				source = containerSnapshotHomeSource{server: &Server{config: &config.Config{Role: config.RoleStandalone}}, target: &containerSnapshotTarget{}}
			}
			capture := func() (map[string]bool, savedTestHome) {
				t.Helper()
				paths := make(map[string]bool)
				saved := mustSaveTestHome(t, source, plainHomeLimits(limit, limit*4))
				defer os.Remove(saved.path)
				file, err := os.Open(saved.path)
				if err != nil {
					t.Fatal(err)
				}
				defer file.Close()
				reader := tar.NewReader(file)
				for {
					header, err := reader.Next()
					if err == io.EOF {
						break
					}
					if err != nil {
						t.Fatal(err)
					}
					paths[header.Name] = true
					if want, ok := state[header.Name]; ok {
						body, err := io.ReadAll(reader)
						if err != nil || string(body) != want {
							t.Fatalf("state %s: got %q, error %v", header.Name, body, err)
						}
					}
				}
				return paths, saved
			}
			paths, saved := capture()
			if len(saved.skipped) != 0 || len(saved.leftOut) != 0 {
				t.Fatalf("reinstallable executable was recorded as lost: %#v", saved)
			}
			if paths[".local/share/claude/versions/2.1.281"] {
				t.Fatal("snapshot retained the reinstallable executable")
			}
			for path := range state {
				if !paths[path] {
					t.Errorf("snapshot lost state %s", path)
				}
			}
			writeHomeFile(t, home, "large-user-file", strings.Repeat("u", limit*2))
			_, saved = capture()
			if len(saved.skipped) != 0 || len(saved.leftOut) != 1 || saved.leftOut[0].Path != "~/large-user-file" {
				t.Fatalf("a user file that does not fit must be recorded as left out: %#v", saved)
			}
		})
	}
}
