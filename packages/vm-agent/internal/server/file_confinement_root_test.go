package server

import (
	"net/http"
	"os"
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
