//go:build linux

package bootstrap

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

func TestRootlessNode_OrdinaryFiltered(t *testing.T) {
	u := requireRootForDevcontainerUser(t)
	account, err := lookupDevcontainerUser(u.Username)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []string{"main", "new", "existing", "retry", "cancel", "history", "no-filter", "credentials"} {
		t.Run(tc, func(t *testing.T) {
			r := newPrivateGitServer(t, tc != "no-filter")
			// Fixture-only Git executable routes synthetic HTTPS hosts to the
			// local TLS server. Production never inherits proxy/TLS overrides.
			wrapper := filepath.Join(sharedTempDir(t, 0755), "git")
			script := "#!/bin/sh\nexport https_proxy='" + os.Getenv("https_proxy") + "'\nexport GIT_SSL_NO_VERIFY=true\nexec /usr/bin/git \"$@\"\n"
			if err := os.WriteFile(wrapper, []byte(script), 0755); err != nil {
				t.Fatal(err)
			}
			oldGit := hostGitBinaryPath
			hostGitBinaryPath = wrapper
			t.Cleanup(func() { hostGitBinaryPath = oldGit })
			credentialCapture := ""
			hookProof := ""
			if tc == "credentials" {
				home := sharedTempDir(t, 0o755)
				if err := os.Chown(home, int(account.uid), int(account.gid)); err != nil {
					t.Fatal(err)
				}
				credentialCapture = filepath.Join(home, "stored-token")
				hookProof = filepath.Join(home, "hook-ran")
				hooks := filepath.Join(home, "hooks")
				if err := os.Mkdir(hooks, 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(hooks, "post-checkout"), []byte("#!/bin/sh\nprintf HOOK_OK > \"$HOME/hook-ran\"\n"), 0o755); err != nil {
					t.Fatal(err)
				}
				helper := filepath.Join(home, "helper")
				if err := os.WriteFile(helper, []byte("#!/bin/sh\nif [ \"$1\" = store ]; then cat > \"$HOME/stored-token\"; else cat >/dev/null; fi\n"), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(home, ".gitconfig"), []byte("[credential]\n helper = "+helper+"\n[core]\n hooksPath = "+hooks+"\n"), 0o644); err != nil {
					t.Fatal(err)
				}
				copy := *account
				copy.home = home
				fakeDevcontainerUser(t, &copy, nil)
			}
			d := sharedTempDir(t, 0755) + "/host repo"
			c := &config.Config{WorkspaceDir: d, Repository: r.repo, CloneURL: r.repo, RepoProvider: r.provider, RepositoryHost: r.host, Branch: "main", BaseBranch: "main", StandaloneCloneFilter: r.filter, Docker: ordinaryDockerConfig()}
			r.workspace.Store(d)
			if tc == "new" || tc == "existing" {
				c.Branch = "sam/" + tc
			}
			st := &bootstrapState{GitHubToken: filteredCloneToken}
			if tc == "retry" {
				r.failFetch.Store(2)
				if e := ensureRepositoryReady(t.Context(), c, st, ""); e == nil || r.fetches.Load() != 2 {
					t.Fatalf("missed intended failure: %v", e)
				}
			}
			if tc == "cancel" {
				r.pause.Store(true)
				ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
				defer cancel()
				err := ensureRepositoryReady(ctx, c, st, "")
				close(r.resume)
				if err == nil || ctx.Err() == nil || r.fetches.Load() != 2 {
					t.Fatalf("missed cancellation: %v", err)
				}
				select {
				case <-r.resumed:
				case <-time.After(4 * time.Second):
					t.Fatal("fixture paused")
				}
				time.Sleep(300 * time.Millisecond)
				if _, e := os.Stat(d + "/.git"); !os.IsNotExist(e) {
					t.Fatal("cancelled checkout remained")
				}
			}
			prepareOrdinaryRepository(t, c, st)
			if credentialCapture != "" {
				if _, err := os.Stat(credentialCapture); !os.IsNotExist(err) {
					t.Fatal("SAM's scoped token reached an ordinary global credential store")
				}
				if proof, err := os.ReadFile(hookProof); err != nil || string(proof) != "HOOK_OK" {
					t.Fatal("credential-store protection disabled the repository's checkout hook")
				}
			}
			assertOrdinaryOwnership(t, d)
			if runOrdinaryGit(t, d, "branch", "--show-current") != c.Branch {
				t.Fatal("wrong branch")
			}
			if tc == "existing" && runOrdinaryGit(t, d, "rev-parse", "--abbrev-ref", "@{upstream}") != "origin/sam/existing" {
				t.Fatal("wrong upstream")
			}
			if b, e := os.ReadFile(d + "/app.txt"); e != nil || string(b) != "current version" {
				t.Fatal("worktree incomplete", e)
			}
			if b, e := os.ReadFile(d + "/.git/config"); e != nil || strings.Contains(string(b), "canary") {
				t.Fatal("unexpected config")
			}
			missing := strings.Contains(runOrdinaryGit(t, d, "rev-list", "--objects", "--all", "--missing=print"), "?")
			if missing == (tc == "no-filter") {
				t.Fatal("filter mismatch")
			}
			if tc == "history" {
				copyDir := sharedTempDir(t, 0755) + "/work"
				if out, e := exec.Command("cp", "-a", d, copyDir).CombinedOutput(); e != nil {
					t.Fatal(e, string(out))
				}
				if ok, out := asUser(t, u, "sh", "-ec", "echo edit > \"$1/app.txt\"", "sh", copyDir); !ok {
					t.Fatal(out)
				}
				git := func(args ...string) (string, error) {
					cmd := exec.Command(gitBinaryPath, append([]string{"-C", copyDir}, args...)...)
					cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: account.uid, Gid: account.gid, Groups: account.groups}}
					cmd.Dir = "/"
					b, e := cmd.Output()
					return string(b), e
				}
				err := completeClone(t.Context(), c, st, git, func(p string) error { return exec.Command("cp", "-rf", p+"/.", copyDir+"/.git/objects/pack").Run() })
				if err != nil {
					t.Fatal(err)
				}
				if runOrdinaryGit(t, copyDir, "show", "HEAD~2:app.txt") != "old version, only in history" {
					t.Fatal("old content missing")
				}
				if b, e := os.ReadFile(copyDir + "/app.txt"); e != nil || string(b) != "edit\n" {
					t.Fatal("edit lost")
				}
				assertOrdinaryOwnership(t, d)
			}
		})
	}
}
