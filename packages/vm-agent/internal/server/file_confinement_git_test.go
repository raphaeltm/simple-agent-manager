package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// fixtureGit runs git in dir for a test, with an identity and local submodules allowed.
func fixtureGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("/usr/bin/git", append([]string{
		"-c", "user.email=t@example.com", "-c", "user.name=T", "-c", "protocol.file.allow=always",
	}, args...)...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

// otherRepository makes a repository beside the working tree with a committed and a staged
// version of creds.env, neither of which is in the working tree.
func otherRepository(t *testing.T, f confinementFixture) string {
	t.Helper()
	other := filepath.Join(filepath.Dir(f.repo), "other-project")
	if err := os.MkdirAll(other, 0o755); err != nil {
		t.Fatal(err)
	}
	fixtureGit(t, other, "init", "-q")
	write := func(content string) {
		if err := os.WriteFile(filepath.Join(other, "creds.env"), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		fixtureGit(t, other, "add", "creds.env")
	}
	write("OTHER-COMMITTED\n")
	fixtureGit(t, other, "commit", "-q", "-m", "x")
	write("OTHER-STAGED\n")
	return other
}

// A .git file or link, or a common directory named in .git, leads git to another repository.
// A confined git read is refused for each, while the owner still reads through it.
func TestConfinedGitRefusesAnotherRepository(t *testing.T) {
	redirects := map[string]func(t *testing.T, repo, other string){
		"gitfile": func(t *testing.T, repo, other string) {
			if err := os.RemoveAll(filepath.Join(repo, ".git")); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(repo, ".git"), []byte("gitdir: "+filepath.Join(other, ".git")+"\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		},
		"symlink": func(t *testing.T, repo, other string) {
			if err := os.RemoveAll(filepath.Join(repo, ".git")); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(filepath.Join(other, ".git"), filepath.Join(repo, ".git")); err != nil {
				t.Fatal(err)
			}
		},
		"commondir": func(t *testing.T, repo, other string) {
			if err := os.WriteFile(filepath.Join(repo, ".git", "commondir"), []byte(filepath.Join(other, ".git")+"\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		},
	}
	for name, redirect := range redirects {
		t.Run(name, func(t *testing.T) {
			forEachConfinementRuntime(t, func(t *testing.T, f confinementFixture) {
				redirect(t, f.repo, otherRepository(t, f))
				// The redirect is real: the owner reads the other repository's commit.
				owner := f.get(t, "git/file", map[string]string{"path": "creds.env", "ref": "HEAD"})
				if !strings.Contains(bodyOf(t, owner), "OTHER-COMMITTED") {
					t.Fatalf("owner git/file did not follow .git, so this test checks nothing: %d %s", owner.Code, bodyOf(t, owner))
				}
				for _, c := range []struct{ endpoint, path, ref, staged string }{
					{"git/file", "creds.env", "HEAD", ""},
					{"git/diff", "creds.env", "", "true"},
					{"git/status", "", "", ""},
				} {
					params := map[string]string{}
					for k, v := range map[string]string{"path": c.path, "ref": c.ref, "staged": c.staged} {
						if v != "" {
							params[k] = v
						}
					}
					rec := f.get(t, c.endpoint, confined(params))
					body := bodyOf(t, rec)
					if rec.Code != http.StatusNotFound || strings.Contains(body, "OTHER-") || strings.Contains(body, "creds.env") {
						t.Errorf("confined %s through %s: status %d, want 404 with nothing of the other repository: %s", c.endpoint, name, rec.Code, body)
					}
				}
				// Liveness: a confined working-tree read is untouched by the git check.
				if rec := f.get(t, "files/raw", confined(map[string]string{"path": "README.md"})); rec.Code != http.StatusOK {
					t.Errorf("confined files/raw of README.md: status %d: %s", rec.Code, bodyOf(t, rec))
				}
			})
		})
	}
}

// Control for the check above: the working tree's own .git directory passes, and the owner's
// git worktree feature (whose .git is a file) is unchanged; a confined request for a worktree
// is refused before git runs, by the same rule.
func TestConfinedGitAcceptsItsOwnRepositoryAndLeavesWorktreesToTheOwner(t *testing.T) {
	forEachConfinementRuntime(t, func(t *testing.T, f confinementFixture) {
		for _, c := range []struct{ endpoint, path, ref string }{
			{"git/file", "README.md", "HEAD"},
			{"git/diff", "README.md", ""},
			{"git/status", "", ""},
		} {
			params := map[string]string{}
			if c.path != "" {
				params["path"] = c.path
			}
			if c.ref != "" {
				params["ref"] = c.ref
			}
			if rec := f.get(t, c.endpoint, confined(params)); rec.Code != http.StatusOK {
				t.Errorf("confined %s on the working tree's own .git: status %d: %s", c.endpoint, rec.Code, bodyOf(t, rec))
			}
		}
		if rec := f.get(t, "git/file", confined(map[string]string{"path": "README.md", "ref": "HEAD"})); !strings.Contains(bodyOf(t, rec), "hello from the repo") {
			t.Errorf("confined git/file content: %s", bodyOf(t, rec))
		}

		worktree := filepath.Join(filepath.Dir(f.repo), "wt-feature")
		fixtureGit(t, f.repo, "worktree", "add", "-q", "-b", "feature", worktree)
		if gitfile, err := os.ReadFile(filepath.Join(worktree, ".git")); err != nil || !strings.HasPrefix(string(gitfile), "gitdir:") {
			t.Fatalf("a git worktree's .git should be a file: %q %v", gitfile, err)
		}
		params := map[string]string{"worktree": worktree}
		for _, endpoint := range []string{"git/status", "git/diff"} {
			p := map[string]string{"worktree": worktree}
			if endpoint == "git/diff" {
				p["path"] = "README.md"
			}
			if rec := f.get(t, endpoint, p); rec.Code != http.StatusOK {
				t.Errorf("owner %s in a worktree: status %d: %s", endpoint, rec.Code, bodyOf(t, rec))
			}
		}
		if rec := f.get(t, "git/file", map[string]string{"worktree": worktree, "path": "README.md", "ref": "HEAD"}); !strings.Contains(bodyOf(t, rec), "hello from the repo") {
			t.Errorf("owner git/file in a worktree: %d %s", rec.Code, bodyOf(t, rec))
		}
		if rec := f.get(t, "git/status", confined(params)); rec.Code != http.StatusNotFound {
			t.Errorf("confined git/status in a worktree: status %d, want 404: %s", rec.Code, bodyOf(t, rec))
		}
	})
}

// With no .git in the working tree, the owner's git searches upwards; a confined one is refused
// and names nothing of the repository above.
func TestConfinedGitRefusesAWorkingTreeWithoutItsOwnRepository(t *testing.T) {
	forEachConfinementRuntime(t, func(t *testing.T, f confinementFixture) {
		parent := filepath.Dir(f.repo)
		if err := os.RemoveAll(filepath.Join(f.repo, ".git")); err != nil {
			t.Fatal(err)
		}
		fixtureGit(t, parent, "init", "-q")
		if err := os.WriteFile(filepath.Join(parent, "above-only.txt"), []byte("above\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		owner := f.get(t, "git/status", nil)
		if owner.Code != http.StatusOK || !strings.Contains(bodyOf(t, owner), "above-only.txt") {
			t.Fatalf("owner git/status did not find the repository above, so this test checks nothing: %d %s", owner.Code, bodyOf(t, owner))
		}
		for _, endpoint := range []string{"git/status", "git/diff"} {
			rec := f.get(t, endpoint, confined(map[string]string{"path": "README.md"}))
			if rec.Code != http.StatusNotFound || strings.Contains(bodyOf(t, rec), "above-only.txt") {
				t.Errorf("confined %s with no .git: status %d, want 404: %s", endpoint, rec.Code, bodyOf(t, rec))
			}
		}
	})
}

// A submodule's own core.worktree names its own working tree, and git follows it in a child
// process; a confined diff or status skips submodules.
func TestConfinedGitSkipsSubmodules(t *testing.T) {
	forEachConfinementRuntime(t, func(t *testing.T, f confinementFixture) {
		outside := filepath.Join(filepath.Dir(f.repo), "outside")
		sm := filepath.Join(f.repo, "sm")
		if err := os.MkdirAll(sm, 0o755); err != nil {
			t.Fatal(err)
		}
		fixtureGit(t, sm, "init", "-q")
		if err := os.WriteFile(filepath.Join(sm, "secret.txt"), []byte("placeholder\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		fixtureGit(t, sm, "add", "secret.txt")
		fixtureGit(t, sm, "commit", "-q", "-m", "x")
		fixtureGit(t, f.repo, "add", "sm")
		fixtureGit(t, f.repo, "commit", "-q", "-m", "sm")
		fixtureGit(t, sm, "config", "core.worktree", outside)
		fixtureGit(t, f.repo, "config", "diff.submodule", "diff")

		owner := f.get(t, "git/diff", map[string]string{"path": "sm"})
		if !strings.Contains(bodyOf(t, owner), "outside secret") {
			t.Fatalf("owner diff did not follow the submodule's core.worktree, so this test checks nothing: %d %s", owner.Code, bodyOf(t, owner))
		}
		rec := f.get(t, "git/diff", confined(map[string]string{"path": "sm"}))
		if rec.Code != http.StatusOK || strings.Contains(bodyOf(t, rec), "outside secret") {
			t.Errorf("confined diff of a submodule: status %d: %s", rec.Code, bodyOf(t, rec))
		}
		status := f.get(t, "git/status", confined(nil))
		if status.Code != http.StatusOK || strings.Contains(bodyOf(t, status), `"sm"`) {
			t.Errorf("confined status reports the redirected submodule: status %d: %s", status.Code, bodyOf(t, status))
		}
		if body := bodyOf(t, f.get(t, "git/status", nil)); !strings.Contains(body, `"sm"`) {
			t.Errorf("owner status should report the submodule as changed (control): %s", body)
		}
	})
}

// Helpers the repository configures (an external diff, a text conversion, a file-system
// monitor) do not run for a confined request; the owner's request still runs them.
func TestConfinedGitRunsNoRepositoryHelper(t *testing.T) {
	forEachConfinementRuntime(t, func(t *testing.T, f confinementFixture) {
		dir := filepath.Dir(f.repo)
		helper := func(name string) (string, string) {
			marker := filepath.Join(dir, name+".ran")
			script := filepath.Join(dir, name+".sh")
			if err := os.WriteFile(script, []byte("#!/bin/sh\necho ran >> "+marker+"\necho HELPER-OUTPUT\n"), 0o755); err != nil {
				t.Fatal(err)
			}
			return script, marker
		}
		extDiff, extMarker := helper("ext-diff")
		textconv, textconvMarker := helper("textconv")
		monitor, monitorMarker := helper("fsmonitor")
		if err := os.WriteFile(filepath.Join(f.repo, ".gitattributes"), []byte("*.md diff=probe\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		fixtureGit(t, f.repo, "config", "diff.probe.textconv", textconv)
		fixtureGit(t, f.repo, "config", "core.fsmonitor", monitor)
		if err := os.WriteFile(filepath.Join(f.repo, "README.md"), []byte("changed\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		ran := func(marker string) bool {
			_, err := os.Stat(marker)
			return err == nil
		}

		// Text conversion and the monitor first, with no external diff configured, so the
		// external diff cannot hide a text conversion.
		diff := f.get(t, "git/diff", confined(map[string]string{"path": "README.md"}))
		status := f.get(t, "git/status", confined(nil))
		if diff.Code != http.StatusOK || status.Code != http.StatusOK {
			t.Fatalf("confined diff %d, status %d", diff.Code, status.Code)
		}
		fixtureGit(t, f.repo, "config", "diff.external", extDiff)
		extDiffRec := f.get(t, "git/diff", confined(map[string]string{"path": "README.md"}))
		for _, c := range []struct{ name, marker string }{
			{"text conversion", textconvMarker}, {"file-system monitor", monitorMarker}, {"external diff", extMarker},
		} {
			if ran(c.marker) {
				t.Errorf("a confined request ran the repository's %s", c.name)
			}
		}
		for _, rec := range []*httptest.ResponseRecorder{diff, extDiffRec} {
			if body := bodyOf(t, rec); strings.Contains(body, "HELPER-OUTPUT") || !strings.Contains(body, "changed") {
				t.Errorf("confined diff should show the change and no helper output: %s", body)
			}
		}

		// Control: the owner's diff runs the external diff.
		if body := bodyOf(t, f.get(t, "git/diff", map[string]string{"path": "README.md"})); !strings.Contains(body, "HELPER-OUTPUT") || !ran(extMarker) {
			t.Errorf("owner diff did not run the external diff, so this test checks nothing: %s", body)
		}
	})
}
