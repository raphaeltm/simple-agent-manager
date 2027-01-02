//go:build linux

package bootstrap

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

func TestRootlessNode_OrdinaryDevCLI(t *testing.T) {
	u := requireRootForDevcontainerUser(t)
	cliPath, e := exec.LookPath("devcontainer")
	if e != nil {
		if os.Getenv("SAM_REQUIRE_ROOT_TESTS") == "1" {
			t.Fatal("devcontainer CLI required for strict initializeCommand regression")
		}
		t.Skip("devcontainer CLI unavailable")
	}
	cli := filepath.Dir(cliPath)
	t.Setenv("PATH", cli+":"+os.Getenv("PATH"))
	t.Setenv("DOCKER_HOST", "unix:///no-docker-used.sock")
	for _, legacy := range []bool{false, true} {
		name := "fresh"
		if legacy {
			name = "legacy"
		}
		t.Run(name, func(t *testing.T) {
			c := newOrdinaryCheckoutFixture(t, map[string]string{
				".devcontainer/devcontainer.json": "{\"image\":\"example.invalid/test\",\"initializeCommand\":\"sh init.sh\"}",
				"init.sh":                         "set -eu\necho STARTED_AS_$(id -u)\nprintf SETUP_OK > .setup-proof\necho WRITE_OK\ngit rev-parse HEAD > version\necho GIT_OK\nexit 47\n",
			})
			if !legacy {
				c.Docker = ordinaryDockerConfig()
			}
			prepareOrdinaryRepository(t, c, nil)
			c.Docker = ordinaryDockerConfig()
			c.InternalGitURL = "https://example.invalid/saved.git"
			prepareOrdinaryRepository(t, c, nil)
			cmd, err := devcontainerCLI(t.Context(), c, "up", "--workspace-folder", c.WorkspaceDir, "--docker-path", "/bin/true", "--skip-post-create")
			if err != nil {
				t.Fatal(err)
			}
			out, err := cmd.CombinedOutput()
			s := string(out)
			if err == nil || !strings.Contains(s, "STARTED_AS_"+u.Uid) {
				t.Fatalf("expected deliberate stop after entering hook, got %v %s", err, s)
			}
			t.Logf("hook user %s, file=%t git=%t", u.Uid, strings.Contains(s, "WRITE_OK"), strings.Contains(s, "GIT_OK"))
			if legacy {
				if !strings.Contains(s, "Permission denied") || strings.Contains(s, "WRITE_OK") {
					t.Fatal(s)
				}
				return
			}
			if b, e := os.ReadFile(c.WorkspaceDir + "/.setup-proof"); e != nil || string(b) != "SETUP_OK" {
				t.Fatal(e, s)
			}
			if b, e := os.ReadFile(c.WorkspaceDir + "/version"); e != nil || strings.TrimSpace(string(b)) != runOrdinaryGit(t, c.WorkspaceDir, "rev-parse", "HEAD") {
				t.Fatal(e, s)
			}
			if !strings.Contains(s, "GIT_OK") {
				t.Fatal(s)
			}
		})
	}
}
func TestRootlessNode_OrdinaryPreviouslyInterrupted(t *testing.T) {
	requireRootForDevcontainerUser(t)
	c := newOrdinaryCheckoutFixture(t, map[string]string{"tracked": "fresh"})
	c.Docker = ordinaryDockerConfig()
	d := c.WorkspaceDir
	prepareOrdinaryRepository(t, c, nil)
	before, _ := os.Stat(d)
	if e := os.WriteFile(unfinishedCloneFile(d), nil, 0600); e != nil {
		t.Fatal(e)
	}
	if e := os.WriteFile(d+"/tracked", []byte("partial"), 0600); e != nil {
		t.Fatal(e)
	}
	prepareOrdinaryRepository(t, c, nil)
	after, _ := os.Stat(d)
	if !os.SameFile(before, after) {
		t.Fatal("inode changed")
	}
	if b, e := os.ReadFile(d + "/tracked"); e != nil || string(b) != "fresh" {
		t.Fatal("did not retry")
	}
	assertOrdinaryOwnership(t, d)
}
func TestRootlessNode_OrdinaryAccountMissing(t *testing.T) {
	requireRootForDevcontainerUser(t)
	c := newOrdinaryCheckoutFixture(t, map[string]string{"tracked": "fresh"})
	c.Docker = config.DockerConfig{Mode: config.DockerModeRootless, RootlessUser: "sam-no-such-docker-user"}
	if e := ensureRepositoryReady(t.Context(), c, nil, ""); e == nil {
		t.Fatal("missing account accepted")
	}
	if _, e := os.Stat(c.WorkspaceDir + "/.git"); !os.IsNotExist(e) {
		t.Fatal("unexpected fallback clone")
	}
}
