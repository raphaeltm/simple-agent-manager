//go:build integration

package bootstrap

import (
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// Debian 9 has git 2.11. That git takes the files a filtered clone left out for deleted ones: a checkout
// reports success without them.
func TestIntegration_OldGitInDevcontainerGetsAFullClone(t *testing.T) {
	requireDockerAvailable(t)
	const image, label, user = "buildpack-deps:stretch-scm", "devcontainer.local_folder", "1000:1000"
	docker := func(args ...string) (string, error) {
		out, err := exec.CommandContext(t.Context(), "/usr/bin/docker", args...).CombinedOutput()
		return strings.TrimSpace(string(out)), err
	}

	// Pull first: mustStartContainer reads the container ID from output that would include the progress.
	if out, err := docker("pull", "--quiet", image); err != nil {
		t.Fatalf("pull %s: %v: %s", image, err, out)
	}

	remote := newPrivateGitServer(t, true)
	host := filepath.Join(t.TempDir(), "workspace")
	if err := remote.clone(t, host, "main", "main"); err != nil {
		t.Fatal(err)
	}
	workspaceID := fmt.Sprintf("ws-old-git-%d", time.Now().UnixNano())
	volume, err := ensureVolumeReady(t.Context(), workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = exec.Command("/usr/bin/docker", "volume", "rm", "-f", volume).Run() })
	if err := populateVolumeFromHost(t.Context(), host, volume, "repo"); err != nil {
		t.Fatal(err)
	}
	containerID := mustStartContainer(t, image, label, workspaceID, "-v", volume+":/workspaces", "--user", user)
	if out, err := docker("exec", "--user", "root", containerID, "chown", "-R", user, "/workspaces"); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	cfg := &config.Config{
		Repository: remote.repo, CloneURL: remote.repo, RepoProvider: remote.provider, RepositoryHost: remote.host,
		WorkspaceDir: host, WorkspaceID: workspaceID, ContainerMode: true, ContainerUser: user, ContainerWorkDir: "/workspaces/repo",
		ContainerLabelKey: label, ContainerLabelValue: workspaceID,
	}
	inWorkspace := func(command string) (string, error) {
		return docker("exec", "--user", user, "--workdir", cfg.ContainerWorkDir, containerID, "sh", "-c", command)
	}

	if version, err := inWorkspace("git version"); err != nil || !strings.HasPrefix(version, "git version 2.11.") {
		t.Fatalf("this test needs the old git: %q, %v", version, err)
	}
	if out, err := inWorkspace("git cat-file -e HEAD~2:app.txt"); err == nil {
		t.Fatalf("the old file is already there, so this proves nothing: %s", out)
	}

	// A version that cannot be read proves nothing: the start goes on with the clone as it is.
	fake := `printf '#!/bin/sh\n[ "$1" = version ] && { echo unknown; exit; }\nexec /usr/bin/git "$@"\n' > /usr/local/bin/git && chmod 755 /usr/local/bin/git`
	if out, err := docker("exec", "--user", "root", containerID, "sh", "-c", fake); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if err := ensureContainerGitCanUseClone(t.Context(), cfg, nil); err != nil {
		t.Fatalf("a check that could not run stopped the start: %v", err)
	}
	if promisor, err := inWorkspace("git config remote.origin.promisor"); err != nil || promisor != "true" {
		t.Fatalf("a check that could not run changed the clone: %q, %v", promisor, err)
	}
	if out, err := docker("exec", "--user", "root", containerID, "rm", "/usr/local/bin/git"); err != nil {
		t.Fatalf("%v: %s", err, out)
	}

	if err := ensureContainerGitCanUseClone(t.Context(), cfg, &bootstrapState{GitHubToken: filteredCloneToken}); err != nil {
		t.Fatal(err)
	}
	if out, err := inWorkspace("git status --porcelain && git checkout -q HEAD~2 && cat app.txt && git status --porcelain"); err != nil || out != "old version, only in history" {
		t.Fatalf("old commit = %q, %v", out, err)
	}
	if out, err := inWorkspace("git fsck --full && touch .git/objects/pack/writable && git checkout -q main && echo x >> app.txt && git -c user.name=x -c user.email=x@example.invalid commit -qam new && git gc -q"); err != nil {
		t.Fatalf("the workspace user cannot work in the repository: %v: %s", err, out)
	}

	// The next start finds a full clone and downloads nothing.
	before := remote.fetches.Load()
	if err := ensureContainerGitCanUseClone(t.Context(), cfg, nil); err != nil {
		t.Fatal(err)
	}
	if after := remote.fetches.Load(); after != before {
		t.Fatalf("downloaded again: %d fetches, then %d", before, after)
	}
}
