package server

import (
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// A confined request reads from the working tree SAM assigned. The workspace's user owns the
// folders that path is made of, so it can replace one with a link; the workspace then resolves
// its working tree somewhere else, and every confined read is refused, on both runtimes.
func TestConfinedReadsRefuseAReplacedWorkingTree(t *testing.T) {
	rename := func(t *testing.T, from, to string) {
		t.Helper()
		if err := os.Rename(from, to); err != nil {
			t.Fatal(err)
		}
	}
	link := func(t *testing.T, target, path string) {
		t.Helper()
		if err := os.Symlink(target, path); err != nil {
			t.Fatal(err)
		}
	}
	swaps := map[string]func(t *testing.T, repo string){
		"the working tree itself": func(t *testing.T, repo string) {
			rename(t, repo, repo+".real")
			link(t, filepath.Join(filepath.Dir(repo), "outside"), repo)
		},
		"a folder above it": func(t *testing.T, repo string) {
			chat := filepath.Dir(repo)
			rename(t, chat, chat+".real")
			stand := chat + ".stand-in"
			if err := os.Mkdir(stand, 0o755); err != nil {
				t.Fatal(err)
			}
			link(t, filepath.Join(chat+".real", "outside"), filepath.Join(stand, filepath.Base(repo)))
			link(t, stand, chat)
		},
	}
	reads := map[string]map[string]string{
		"files/raw":      {"path": "secret.txt"},
		"files/download": {"path": "secret.txt"},
		"git/file":       {"path": "secret.txt"},
		"git/diff":       {"path": "secret.txt"},
		"files/list":     {},
		"files/find":     {},
		"git/status":     {},
	}
	for _, runtime := range []confinementRuntime{confinementStandalone, confinementDevcontainer} {
		for name, swap := range swaps {
			t.Run(string(runtime)+"/"+name, func(t *testing.T) {
				f := newConfinementFixture(t, runtime)
				if rec := f.get(t, "files/raw", confined(map[string]string{"path": "README.md"})); rec.Code != http.StatusOK {
					t.Fatalf("before the swap: status %d: %s", rec.Code, bodyOf(t, rec))
				}
				swap(t, f.repo)
				for endpoint, params := range reads {
					rec := f.get(t, endpoint, confined(params))
					if body := bodyOf(t, rec); rec.Code != http.StatusNotFound || strings.Contains(body, "secret") {
						t.Errorf("%s after the swap: status %d, want 404 without content: %s", endpoint, rec.Code, body)
					}
				}
				// The owner is not confined and reads what the workspace resolves: the swap is real,
				// so the refusals above come from the check, not from a broken fixture.
				rec := f.get(t, "files/raw", map[string]string{"path": "secret.txt"})
				if body := bodyOf(t, rec); rec.Code != http.StatusOK || !strings.Contains(body, "outside secret") {
					t.Fatalf("owner read after the swap: status %d: %s", rec.Code, body)
				}
				if f.dockerCalls != nil && !slices.ContainsFunc(f.dockerCalls(), func(call string) bool {
					return strings.HasPrefix(call, "exec ")
				}) {
					t.Fatal("no request reached docker exec")
				}
			})
		}
	}
}

// A worktree is a directory the workspace chose, so a confined request cannot name one, not even
// the working tree itself. The owner still can.
func TestConfinedReadsRefuseAWorktree(t *testing.T) {
	forEachConfinementRuntime(t, func(t *testing.T, f confinementFixture) {
		params := map[string]string{"path": "README.md", "worktree": f.repo}
		if rec := f.get(t, "files/raw", params); rec.Code != http.StatusOK {
			t.Fatalf("owner read of a worktree: status %d: %s", rec.Code, bodyOf(t, rec))
		}
		for _, endpoint := range []string{"files/raw", "files/list", "git/status"} {
			if rec := f.get(t, endpoint, confined(params)); rec.Code != http.StatusNotFound {
				t.Errorf("confined %s of a worktree: status %d, want 404: %s", endpoint, rec.Code, bodyOf(t, rec))
			}
		}
	})
}

func TestConfineAssignedRoot(t *testing.T) {
	cases := []struct {
		assigned, resolved string
		ok                 bool
	}{
		{"/workspaces/repo", "/workspaces/repo", true},
		{"/workspaces/repo/", "/workspaces/repo", true},
		{"/opt/sam/chats/3/work", "/opt/sam/chats/3/work", true},
		{"/workspaces/repo", "/workspaces", false},
		{"/workspaces/repo", "/home/node", false},
		{"/workspaces/repo", "/workspaces/repo/sub", false},
		{"/workspaces/repo", "", false},
		{"workspaces/repo", "workspaces/repo", false},
	}
	for _, tc := range cases {
		if err := confineAssignedRoot(tc.assigned, tc.resolved); (err == nil) != tc.ok {
			t.Errorf("confineAssignedRoot(%q, %q) err=%v, want ok=%v", tc.assigned, tc.resolved, err, tc.ok)
		}
	}
}

// The working tree is checked again in the same command that resolves the path, so a swap made
// right after the first check is still refused. The fake docker CLI makes the swap the moment
// the working-tree check has run (devcontainer runtime only: the hook is in the docker CLI).
func TestConfinedReadsRefuseAWorkingTreeSwappedAfterTheCheck(t *testing.T) {
	f := newConfinementFixture(t, confinementDevcontainer)
	inner := dockerBinaryPath
	wrapper := filepath.Join(t.TempDir(), "docker")
	swapped := filepath.Join(filepath.Dir(wrapper), "swapped")
	script := `#!/bin/sh
case "$*" in
  *" realpath .")
    '` + inner + `' "$@"; status=$?
    if [ ! -e '` + swapped + `' ]; then
      mv '` + f.repo + `' '` + f.repo + `.real' && ln -s '` + filepath.Join(filepath.Dir(f.repo), "outside") + `' '` + f.repo + `' && touch '` + swapped + `'
    fi
    exit $status ;;
esac
exec '` + inner + `' "$@"
`
	if err := os.WriteFile(wrapper, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	dockerBinaryPath = wrapper
	t.Setenv("SAM_DOCKER_CLI_PATH", wrapper)
	t.Cleanup(func() { dockerBinaryPath = inner })

	rec := f.get(t, "files/raw", confined(map[string]string{"path": "secret.txt"}))
	if body := bodyOf(t, rec); rec.Code != http.StatusNotFound || strings.Contains(body, "secret") {
		t.Errorf("read after a swap behind the check: status %d, want 404 without content: %s", rec.Code, body)
	}
	if _, err := os.Stat(swapped); err != nil {
		t.Fatal("the swap never ran, so this test checked nothing")
	}
	// The swap is real: the owner, who is not confined, now reads the outside file.
	if rec := f.get(t, "files/raw", map[string]string{"path": "secret.txt"}); !strings.Contains(bodyOf(t, rec), "outside secret") {
		t.Fatalf("owner read after the swap: status %d: %s", rec.Code, bodyOf(t, rec))
	}
}

// Git takes its working tree from core.worktree, which the workspace can point anywhere. A
// confined git command names the working tree itself, so the setting cannot carry a teammate's
// diff outside it. The owner's commands keep the workspace's own settings.
func TestConfinedGitIgnoresARedirectedWorkTree(t *testing.T) {
	forEachConfinementRuntime(t, func(t *testing.T, f confinementFixture) {
		git := func(stdin string, args ...string) string {
			t.Helper()
			cmd := exec.Command("/usr/bin/git", args...)
			cmd.Dir = f.repo
			cmd.Stdin = strings.NewReader(stdin)
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("git %v: %v\n%s", args, err, out)
			}
			return strings.TrimSpace(string(out))
		}
		blob := git("placeholder\n", "hash-object", "-w", "--stdin")
		git("", "config", "core.worktree", filepath.Join(filepath.Dir(f.repo), "outside"))
		git("", "update-index", "--add", "--cacheinfo", "100644,"+blob+",secret.txt")

		// The redirect is real: the owner's diff reads the outside file.
		if body := bodyOf(t, f.get(t, "git/diff", map[string]string{"path": "secret.txt"})); !strings.Contains(body, "outside secret") {
			t.Fatalf("owner diff did not follow core.worktree, so this test checks nothing: %s", body)
		}
		for _, endpoint := range []string{"git/diff", "git/status"} {
			rec := f.get(t, endpoint, confined(map[string]string{"path": "secret.txt"}))
			if body := bodyOf(t, rec); strings.Contains(body, "outside secret") {
				t.Errorf("confined %s followed core.worktree: status %d: %s", endpoint, rec.Code, body)
			}
		}
		// Liveness: a confined diff of a file in the working tree still works.
		if rec := f.get(t, "git/diff", confined(map[string]string{"path": "README.md"})); rec.Code != http.StatusOK {
			t.Errorf("confined diff of README.md: status %d: %s", rec.Code, bodyOf(t, rec))
		}
	})
}
