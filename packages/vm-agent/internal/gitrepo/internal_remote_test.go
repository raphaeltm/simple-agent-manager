package gitrepo

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestInternalRemoteHandoff(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	git := func(repo string, args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	git(dir, "init", "-b", "main", "primary")
	primary := filepath.Join(dir, "primary")
	commit := func(repo, msg string) {
		git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", msg)
	}
	commit(primary, "base")
	base := git(primary, "rev-parse", "HEAD")
	git(dir, "init", "--bare", "secondary")
	const remote = "https://git.example.test/git/project.git"
	transport := "url.file://" + filepath.Join(dir, "secondary") + ".insteadOf=" + remote
	for _, chat := range []string{"a", "b"} {
		git(dir, "clone", primary, chat)
		work := filepath.Join(dir, chat)
		git(work, "remote", "add", "sam", "https://other.example.test/other.git")
		for range 2 {
			ConfigureInternalRemote(t.Context(), work, remote)
		}
		if git(work, "remote", "get-url", "sam") != "https://other.example.test/other.git" ||
			git(work, "remote", "get-url", "--push", "--all", "sam-internal") != remote ||
			git(work, "remote", "get-url", "origin") != primary ||
			git(work, "rev-parse", "--abbrev-ref", "@{upstream}") != "origin/main" {
			t.Fatal("remote or tracking changed")
		}
	}
	a, b := filepath.Join(dir, "a"), filepath.Join(dir, "b")
	commit(a, "experiment")
	git(a, "-c", transport, "push", "sam-internal", "HEAD:refs/heads/experiments/test")
	git(b, "-c", transport, "fetch", "--no-tags", "sam-internal", "refs/heads/experiments/test")
	if git(b, "rev-parse", "FETCH_HEAD") != git(a, "rev-parse", "HEAD") || git(primary, "rev-parse", "HEAD") != base || git(b, "rev-parse", "HEAD") != base {
		t.Fatal("wrong commit or changed checkout")
	}
}
