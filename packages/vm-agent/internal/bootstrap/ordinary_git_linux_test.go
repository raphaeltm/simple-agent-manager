//go:build linux

package bootstrap

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

func ordinaryDockerConfig() config.DockerConfig {
	return config.DockerConfig{Mode: config.DockerModeRootless, RootlessUser: "nobody"}
}
func runOrdinaryGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	ok, out := asUser(t, requireRootForDevcontainerUser(t), append([]string{gitBinaryPath, "-C", dir}, args...)...)
	if !ok {
		t.Fatalf("ordinary git %s: %s", args[0], out)
	}
	return strings.TrimSpace(out)
}
func prepareOrdinaryRepository(t *testing.T, c *config.Config, st *bootstrapState) {
	t.Helper()
	if err := ensureRepositoryReady(t.Context(), c, st, ""); err != nil {
		t.Fatal(err)
	}
}
func assertOrdinaryOwnership(t *testing.T, dir string) {
	t.Helper()
	u := requireRootForDevcontainerUser(t)
	err := filepath.Walk(dir, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if strconv.FormatUint(uint64(info.Sys().(*syscall.Stat_t).Uid), 10) != u.Uid {
			t.Fatalf("not owned by ordinary account: %s", path)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
func TestRootlessNode_OrdinarySetupRestart(t *testing.T) {
	u := requireRootForDevcontainerUser(t)
	c := newOrdinaryCheckoutFixture(t, map[string]string{"tracked": "first", ".devcontainer/devcontainer.json": "{\"initializeCommand\":\"sh init.sh\"}", "init.sh": "set -eu\nprintf SETUP_OK > .setup-proof\nprintf changed > tracked\ngit rev-parse HEAD > version\n"})
	d := c.WorkspaceDir
	c.Docker = ordinaryDockerConfig()
	pin, err := os.Open(d)
	if err != nil {
		t.Fatal(err)
	}
	defer pin.Close()
	before, _ := pin.Stat()
	prepareOrdinaryRepository(t, c, nil)
	assertOrdinaryOwnership(t, d)
	ok, out := asUser(t, u, "sh", "-ec", "cd \"$1\" && sh init.sh && test -s .setup-proof && test -s version", "sh", d)
	if !ok {
		t.Fatal(out)
	}
	runOrdinaryGit(t, d, "remote", "add", "sam", "https://example.invalid/owner.git")
	c.InternalGitURL = "https://example.invalid/new.git"
	for i := 0; i < 3; i++ {
		prepareOrdinaryRepository(t, c, nil)
	}
	if runOrdinaryGit(t, d, "remote", "get-url", "sam-internal") != c.InternalGitURL || runOrdinaryGit(t, d, "remote", "get-url", "sam") != "https://example.invalid/owner.git" {
		t.Fatal("remote missing or overwritten")
	}
	after, _ := os.Stat(d)
	if !os.SameFile(before, after) {
		t.Fatal("root replaced")
	}
	for k, v := range map[string]string{"tracked": "changed", ".setup-proof": "SETUP_OK"} {
		b, e := os.ReadFile(d + "/" + k)
		if e != nil || string(b) != v {
			t.Fatal(k, e)
		}
	}
	assertOrdinaryOwnership(t, d)
}
func TestRootlessNode_OrdinaryLegacy(t *testing.T) {
	u := requireRootForDevcontainerUser(t)
	c := newOrdinaryCheckoutFixture(t, map[string]string{"tracked": "legacy"})
	prepareOrdinaryRepository(t, c, nil)
	c.Docker = ordinaryDockerConfig()
	c.InternalGitURL = "https://example.invalid/new.git"
	dir := c.WorkspaceDir
	prepareOrdinaryRepository(t, c, nil)
	ok, _ := asUser(t, u, "test", "-w", dir)
	if ok {
		t.Fatal("unexpected silent migration")
	}
	data, err := os.ReadFile(dir + "/.git/config")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), c.InternalGitURL) {
		t.Fatal("legacy clone was mutated by privileged Git")
	}
	if data, e := os.ReadFile(dir + "/tracked"); e != nil || string(data) != "legacy" {
		t.Fatal("lost file")
	}
}

func TestRootlessNode_OrdinaryLockfileInFreshClone(t *testing.T) {
	requireRootForDevcontainerUser(t)
	cfg := newOrdinaryCheckoutFixture(t, map[string]string{
		".devcontainer/devcontainer.json": "{}",
	})
	cfg.Docker = ordinaryDockerConfig()
	prepareOrdinaryRepository(t, cfg, nil)
	path := repoDevcontainerLockfilePath(cfg.WorkspaceDir, "")
	for _, content := range []string{"missing", "", "{}"} {
		if content != "missing" {
			if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		if args := devcontainerLockfileArgs(cfg, path); len(args) != 0 {
			t.Fatalf("fresh ordinary configuration must permit writing %s lockfile: %v", content, args)
		}
	}
	if args := devcontainerLockfileArgs(cfg, ""); len(args) != 1 || args[0] != "--no-lockfile" {
		t.Fatal("generated default configuration must retain lockfile protection")
	}
}
func TestRootlessNode_OrdinaryRetry(t *testing.T) {
	requireRootForDevcontainerUser(t)
	c := newOrdinaryCheckoutFixture(t, map[string]string{"tracked": "ok"})
	c.Docker = ordinaryDockerConfig()
	c.Branch = "missing"
	d := c.WorkspaceDir
	pin, _ := os.Open(d)
	defer pin.Close()
	before, _ := pin.Stat()
	if err := ensureRepositoryReady(t.Context(), c, nil, ""); err == nil || !strings.Contains(err.Error(), "branch") {
		t.Fatalf("want failed clone, got %v", err)
	}
	if _, e := os.Stat(unfinishedCloneFile(d)); e != nil {
		t.Fatal(e)
	}
	c.Branch = "main"
	prepareOrdinaryRepository(t, c, nil)
	if _, e := os.Stat(unfinishedCloneFile(d)); !os.IsNotExist(e) {
		t.Fatal("marker survived")
	}
	after, _ := os.Stat(d)
	if !os.SameFile(before, after) {
		t.Fatal("inode changed")
	}
	assertOrdinaryOwnership(t, d)
}
func TestRootlessNode_OrdinarySubmodule(t *testing.T) {
	requireRootForDevcontainerUser(t)
	dep := newOrdinaryCheckoutFixture(t, map[string]string{"content": "module"})
	c := newOrdinaryCheckoutFixture(t, map[string]string{".gitmodules": "[submodule \"nested\"]\n path = nested\n url = " + dep.CloneURL + "\n", "tracked": "app"})
	base := filepath.Dir(c.WorkspaceDir)
	seed := base + "/src"
	ref := strings.TrimSpace(runCheckoutBranchGit(t, filepath.Dir(dep.WorkspaceDir)+"/src", "rev-parse", "HEAD"))
	runCheckoutBranchGit(t, seed, "update-index", "--add", "--cacheinfo", "160000,"+ref+",nested")
	runCheckoutBranchGit(t, seed, "-c", "user.name=Lab", "-c", "user.email=lab@example.invalid", "commit", "-m", "dependency")
	runCheckoutBranchGit(t, seed, "push", base+"/repo.git", "main")
	runCheckoutBranchGit(t, base+"/repo.git", "update-server-info")
	c.Docker = ordinaryDockerConfig()
	prepareOrdinaryRepository(t, c, nil)
	got, err := os.ReadFile(c.WorkspaceDir + "/nested/content")
	if err != nil || string(got) != "module" {
		t.Fatalf("module missing: %v", err)
	}
	assertOrdinaryOwnership(t, c.WorkspaceDir)
}
