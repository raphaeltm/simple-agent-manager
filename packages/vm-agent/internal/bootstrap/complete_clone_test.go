package bootstrap

import (
	"context"
	"errors"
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

// oldGitContainer is a filtered clone on the VM and the copy of it that a devcontainer gets.
type oldGitContainer struct {
	cfg       *config.Config
	container string
	// missesFiles makes the container's git find a commit without its files.
	missesFiles bool
}

func newOldGitContainer(t *testing.T, remote *privateGitServer) oldGitContainer {
	t.Helper()
	root := t.TempDir()
	host, container := filepath.Join(root, "host"), filepath.Join(root, "container")
	if err := remote.clone(t, host, "main", "main"); err != nil {
		t.Fatal(err)
	}
	if missingObjects(t, host) == 0 {
		t.Fatal("the clone is already complete, so this proves nothing")
	}
	if output, err := exec.Command("cp", "-a", host, container).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, output)
	}
	return oldGitContainer{container: container, cfg: &config.Config{
		Repository: remote.repo, CloneURL: remote.repo, RepoProvider: remote.provider, RepositoryHost: remote.host, WorkspaceDir: host,
	}}
}

func (c oldGitContainer) git(args ...string) (string, error) {
	if args[0] == "rev-list" && c.missesFiles {
		return "", errors.New("exit status 128") // what git 1.8 and 2.11 do
	}
	output, err := exec.Command(gitBinaryPath, append([]string{"-C", c.container}, args...)...).Output()
	return string(output), err
}

func (c oldGitContainer) complete(t *testing.T, token string) error {
	t.Helper()
	return completeClone(t.Context(), c.cfg, &bootstrapState{GitHubToken: token}, c.git, func(packs string) error {
		if output, err := exec.Command("cp", "-rf", packs+"/.", filepath.Join(c.container, ".git", "objects", "pack")).CombinedOutput(); err != nil {
			return errors.New(string(output))
		}
		return nil
	})
}

func TestCompleteCloneGivesAnOldGitEveryFile(t *testing.T) {
	remote := newPrivateGitServer(t, true)
	c := newOldGitContainer(t, remote)
	if err := os.WriteFile(filepath.Join(c.container, "app.txt"), []byte("changed by a setup script"), 0o600); err != nil {
		t.Fatal(err)
	}

	// What git 2.17 to 2.23 got, before a rebuild with an older image.
	if _, err := c.git("config", "extensions.partialClone", "origin"); err != nil {
		t.Fatal(err)
	}

	if err := c.complete(t, filteredCloneToken); err != nil {
		t.Fatal(err)
	}
	if missing := missingObjects(t, c.container); missing != 0 {
		t.Fatalf("%d objects are still missing", missing)
	}
	if format, err := c.git("config", "core.repositoryformatversion"); err != nil || strings.TrimSpace(format) != "0" {
		t.Fatalf("git before 2.7 refuses format version %q: %v", format, err)
	}
	// Without the promisor setting, git does not download: this content has to be there.
	if out, err := c.git("config", "--get-regexp", `promisor|partialclone`); err == nil {
		t.Fatalf("still marked as a filtered clone: %s", out)
	}
	if out, err := c.git("show", "HEAD~1:app.txt"); err != nil || out != "current version" {
		t.Fatalf("current file = %q, %v", out, err)
	}
	if out, err := c.git("show", "HEAD~2:app.txt"); err != nil || out != "old version, only in history" {
		t.Fatalf("old file = %q, %v", out, err)
	}
	if body, _ := os.ReadFile(filepath.Join(c.container, "app.txt")); string(body) != "changed by a setup script" {
		t.Fatalf("the working tree changed: %q", body)
	}
	stored, _ := os.ReadFile(filepath.Join(c.cfg.WorkspaceDir, ".git", "config"))
	if strings.Contains(string(stored), "canary") {
		t.Fatal("the token was saved")
	}
}

// A failed start is tried again on the same VM, possibly much later.
func TestCompleteCloneWorksAfterTheRemoteChanged(t *testing.T) {
	remote := newPrivateGitServer(t, true)
	runCheckoutBranchGit(t, remote.bare, "tag", "latest", "main~1")
	runCheckoutBranchGit(t, remote.bare, "branch", "topic", "main")
	c := newOldGitContainer(t, remote)
	runCheckoutBranchGit(t, remote.bare, "tag", "--force", "latest", "main")
	runCheckoutBranchGit(t, remote.bare, "branch", "-D", "topic")
	runCheckoutBranchGit(t, remote.bare, "branch", "topic/part", "main")
	runCheckoutBranchGit(t, remote.bare, "branch", "-D", "sam/existing")
	// main is rewritten: the content of the commits that the workspace has is on no branch any more.
	tree := runCheckoutBranchGit(t, remote.bare, "rev-parse", "main~2^{tree}")
	rewritten := runCheckoutBranchGit(t, remote.bare, "-c", "user.name=x", "-c", "user.email=x@example.invalid", "commit-tree", tree, "-m", "rewritten")
	runCheckoutBranchGit(t, remote.bare, "update-ref", "refs/heads/main", rewritten)
	runCheckoutBranchGit(t, remote.bare, "tag", "--force", "latest", rewritten)
	runCheckoutBranchGit(t, remote.bare, "update-ref", "refs/heads/topic/part", rewritten)

	for attempt := range 2 { // The second one finds what the first one left on the VM.
		if err := c.complete(t, filteredCloneToken); err != nil {
			t.Fatal(err)
		}
		if missing := missingObjects(t, c.container); missing != 0 {
			t.Fatalf("attempt %d: %d objects are still missing", attempt, missing)
		}
		if out, err := c.git("show", "origin/sam/existing:existing.txt"); err != nil || out != "only on the existing branch" {
			t.Fatalf("file of a deleted branch = %q, %v", out, err)
		}
		if _, err := c.git("config", "remote.origin.promisor", "true"); err != nil {
			t.Fatal(err)
		}
		if attempt == 0 {
			runCheckoutBranchGit(t, remote.bare, "branch", "-D", "topic/part")
			runCheckoutBranchGit(t, remote.bare, "branch", "topic", rewritten)
		}
	}
}

func TestCompleteCloneNeedsOneDownloadAndNoBackgroundWork(t *testing.T) {
	remote := newPrivateGitServer(t, true)
	c := newOldGitContainer(t, remote)
	trace := filepath.Join(t.TempDir(), "trace")
	t.Setenv("GIT_TRACE", trace)
	if err := c.complete(t, filteredCloneToken); err != nil {
		t.Fatal(err)
	}
	commands, err := os.ReadFile(trace)
	if err != nil || !strings.Contains(string(commands), "--refetch") {
		t.Fatalf("the trace does not show the download: %v", err)
	}
	if strings.Contains(string(commands), "maintenance run") || strings.Contains(string(commands), "gc --auto") {
		t.Fatal("git replaces packs in the background while they are copied")
	}
	if strings.Contains(string(commands), "--stdin origin") {
		t.Fatal("the full download left files out, although the remote did not change")
	}
}

func TestCompleteCloneFailsWhenTheDownloadFails(t *testing.T) {
	remote := newPrivateGitServer(t, true)
	c := newOldGitContainer(t, remote)
	err := c.complete(t, "canary-refused")
	if err == nil {
		t.Fatal("reported success although files are missing")
	}
	if strings.Contains(err.Error(), "canary") {
		t.Fatal("the error shows the token")
	}
	if promisor, _ := c.git("config", "--get", "remote.origin.promisor"); strings.TrimSpace(promisor) != "true" {
		t.Fatal("an incomplete clone is marked as complete, so the next start would not repair it")
	}
}

func TestCompleteCloneFailsWhenTheContainerStillMissesFiles(t *testing.T) {
	remote := newPrivateGitServer(t, true)
	c := newOldGitContainer(t, remote)
	c.missesFiles = true
	if err := c.complete(t, filteredCloneToken); err == nil {
		t.Fatal("reported success although files are missing")
	}
	if promisor, _ := c.git("config", "--get", "remote.origin.promisor"); strings.TrimSpace(promisor) != "true" {
		t.Fatal("a newer git in the next devcontainer could no longer download the files")
	}
}

// Both ways to start a workspace, with a docker that runs the container's git on the VM's directory.
func TestEveryStartCompletesTheCloneForAnOldGit(t *testing.T) {
	for name, start := range map[string]func(context.Context, *config.Config) error{
		"on demand": func(ctx context.Context, cfg *config.Config) error {
			_, err := PrepareWorkspace(ctx, cfg, ProvisionState{
				GitHubToken: filteredCloneToken, CloneURL: cfg.CloneURL, RepoProvider: cfg.RepoProvider, RepositoryHost: cfg.RepositoryHost,
			}, nil)
			return err
		},
		"at boot": func(ctx context.Context, cfg *config.Config) error {
			cfg.BootstrapToken, cfg.BootstrapStatePath = "token", filepath.Join(t.TempDir(), "state.json")
			if err := saveState(cfg.BootstrapStatePath, &bootstrapState{WorkspaceID: cfg.WorkspaceID, CallbackToken: "callback", GitHubToken: filteredCloneToken}); err != nil {
				return err
			}
			return Run(ctx, cfg, nil)
		},
	} {
		t.Run(name, func(t *testing.T) {
			remote := newPrivateGitServer(t, true)
			bin, workspace := t.TempDir(), filepath.Join(t.TempDir(), "workspace")
			script := `#!/bin/sh
case "$*" in
"ps "*) echo 0123456789ab ;;
"exec "*" git version") echo "git version 2.11.4" ;;
"exec --workdir "*) shift 5; cd "$WORKSPACE" && exec ` + gitBinaryPath + ` "$@" ;;
esac
`
			for _, tool := range []string{"docker", "devcontainer"} {
				if err := os.WriteFile(filepath.Join(bin, tool), []byte(script), 0o700); err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
			t.Setenv("WORKSPACE", workspace)
			original := dockerBinaryPath
			dockerBinaryPath = filepath.Join(bin, "docker")
			t.Cleanup(func() { dockerBinaryPath = original })
			remote.workspace.Store(workspace)
			controlPlane := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if missing := missingObjects(t, workspace); missing != 0 {
					t.Errorf("reported ready while %d objects are missing", missing)
				}
				_, _ = w.Write([]byte(`{"status":"running"}`))
			}))
			defer controlPlane.Close()

			ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
			defer cancel()
			if err := start(ctx, &config.Config{
				WorkspaceID: "ws-old-git", ControlPlaneURL: controlPlane.URL, CallbackToken: "callback", Port: 8080,
				Repository: remote.repo, CloneURL: remote.repo, RepoProvider: remote.provider, RepositoryHost: remote.host,
				Branch: "main", WorkspaceDir: workspace, ContainerWorkDir: workspace, StandaloneCloneFilter: remote.filter,
				DefaultDevcontainerConfigPath: filepath.Join(t.TempDir(), "devcontainer.json"),
			}); err != nil {
				t.Error(err)
			}
			if missing := missingObjects(t, workspace); missing != 0 {
				t.Fatalf("%d objects are missing after the start", missing)
			}
		})
	}
}
