//go:build linux

package bootstrap

import (
	"context"
	"os"
	"os/user"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/bootlog"
	"github.com/workspace/vm-agent/internal/config"
)

// These tests switch user for real, which needs root. CI runs them as root in VM Agent Test
// ("Run VM Agent network namespace tests as root"), where SAM_REQUIRE_ROOT_TESTS=1 turns a skip
// into a failure.
func requireRootForDevcontainerUser(t *testing.T) *user.User {
	t.Helper()
	if os.Geteuid() != 0 {
		if os.Getenv("SAM_REQUIRE_ROOT_TESTS") == "1" {
			t.Fatal("devcontainer user tests need root")
		}
		t.Skip("devcontainer user tests need root")
	}
	u, err := user.Lookup("nobody")
	if err != nil {
		t.Fatalf("look up nobody: %v", err)
	}
	return u
}

// sharedTempDir is a directory an unprivileged user can enter; t.TempDir is 0700.
func sharedTempDir(t *testing.T, mode os.FileMode) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "sam-devcontainer-user-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	if err := os.Chmod(dir, mode); err != nil {
		t.Fatal(err)
	}
	return dir
}

type rootlessRun struct {
	err      error
	record   string // directory the fake CLI wrote what it saw into
	bootLog  *capturedBootLog
	buildErr string
}

func (r rootlessRun) read(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(r.record, name))
	if err != nil {
		t.Fatalf("the fake devcontainer CLI did not record %s: %v", name, err)
	}
	return string(b)
}

// runRootlessRepository boots a repository whose initializeCommand writes into the repository,
// on a node whose Docker user is nobody, through the real ensureDevcontainerReady. The fake CLI
// records who it ran as, its environment, whether it could read the override file, and whether
// the initializeCommand's write landed. It fails the repository build when the write is refused,
// as a real initializeCommand would, and starts the default image.
func runRootlessRepository(t *testing.T, failDefault bool) rootlessRun {
	t.Helper()
	bin := sharedTempDir(t, 0o755)
	record := sharedTempDir(t, 0o777)
	if err := os.WriteFile(filepath.Join(bin, "docker"), []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	fake := `#!/bin/sh
rec="` + record + `"
echo "uid=$(id -u) groups=$(id -G) $1" >> "$rec/calls.log"
case "$1" in
  read-configuration)
    env | cut -d= -f1 | sort > "$rec/env.keys"
    echo '{"outcome":"success","mergedConfiguration":{"image":"node:20","initializeCommand":"touch .env"}}'
    exit 0
    ;;
  up)
    case "$*" in *default-devcontainer*)
      if [ -e "$rec/fail-default" ]; then echo "default image failed" >&2; exit 1; fi
      echo '{"outcome":"success","containerId":"c1"}'; exit 0 ;;
    esac
    ws=""; ov=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --workspace-folder) ws="$2"; shift ;;
        --override-config) ov="$2"; shift ;;
      esac
      shift
    done
    if [ -n "$ov" ] && cat "$ov" > /dev/null 2>&1; then echo readable > "$rec/override"; else echo unreadable > "$rec/override"; fi
    if (cd "$ws" && touch .env) 2>/dev/null; then
      echo written > "$rec/write"
    else
      echo refused > "$rec/write"
      echo "touch: cannot touch '.env': Permission denied" >&2
      exit 1
    fi
    echo '{"outcome":"success","containerId":"c1"}'
    ;;
esac
exit 0
`
	if err := os.WriteFile(filepath.Join(bin, "devcontainer"), []byte(fake), 0o755); err != nil {
		t.Fatal(err)
	}
	if failDefault {
		if err := os.WriteFile(filepath.Join(record, "fail-default"), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	t.Setenv("DOCKER_HOST", "unix:///run/user/65534/docker.sock")
	t.Setenv("SAM_AGENT_ONLY_PROBE", "must-not-reach-the-cli")

	workspaceDir := sharedTempDir(t, 0o755)
	if err := os.MkdirAll(filepath.Join(workspaceDir, ".devcontainer"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspaceDir, ".devcontainer", "devcontainer.json"),
		[]byte(`{"image":"node:20","initializeCommand":"touch .env"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	captured := &capturedBootLog{}
	reporter := bootlog.New("", "ws-test")
	reporter.SetBroadcaster(captured)
	cfg := &config.Config{
		WorkspaceID:                   "ws-test",
		WorkspaceDir:                  workspaceDir,
		Repository:                    "example/repo",
		ContainerMode:                 true,
		ContainerLabelKey:             "devcontainer.local_folder",
		ContainerLabelValue:           workspaceDir,
		DefaultDevcontainerConfigPath: filepath.Join(sharedTempDir(t, 0o755), "default-devcontainer.json"),
		DefaultDevcontainerImage:      "mcr.microsoft.com/devcontainers/base:ubuntu",
		Docker:                        config.DockerConfig{Mode: config.DockerModeRootless, RootlessUser: "nobody"},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_, err := ensureDevcontainerReady(ctx, cfg, "sam-ws-test", "", "", nil, reporter)
	buildErr, _ := os.ReadFile(filepath.Join(workspaceDir, ".devcontainer-build-error.log"))
	return rootlessRun{err: err, record: record, bootLog: captured, buildErr: string(buildErr)}
}

func TestRootlessNode_DevcontainerCLIRunsAsTheDockerUserAndExplainsInitializeCommand(t *testing.T) {
	nobody := requireRootForDevcontainerUser(t)
	run := runRootlessRepository(t, false)
	if run.err != nil {
		t.Fatalf("ensureDevcontainerReady: %v", run.err)
	}

	calls := run.read(t, "calls.log")
	if !strings.Contains(calls, "read-configuration") || !strings.Contains(calls, " up") {
		t.Fatalf("liveness: the CLI should have read the configuration and started containers; calls:\n%s", calls)
	}
	for _, line := range strings.Split(strings.TrimSpace(calls), "\n") {
		fields := strings.Fields(line)
		if fields[0] != "uid="+nobody.Uid {
			t.Errorf("devcontainer CLI ran as %s, want uid=%s: %q", fields[0], nobody.Uid, line)
		}
		groups := strings.TrimPrefix(fields[1], "groups=")
		for _, g := range append([]string{groups}, fields[2:len(fields)-1]...) {
			if g == "0" {
				t.Errorf("devcontainer CLI kept root's group: %q", line)
			}
		}
	}

	keys := strings.Fields(run.read(t, "env.keys"))
	for _, want := range []string{"PATH", "HOME", "USER", "LOGNAME", "LANG", "DOCKER_HOST", "XDG_RUNTIME_DIR"} {
		if !slices.Contains(keys, want) {
			t.Errorf("CLI environment lacks %s; keys: %v", want, keys)
		}
	}
	// The shell itself adds PWD, SHLVL and _; nothing else may come from the agent.
	for _, k := range keys {
		switch k {
		case "PATH", "HOME", "USER", "LOGNAME", "LANG", "DOCKER_HOST", "XDG_RUNTIME_DIR", "PWD", "SHLVL", "_", "OLDPWD":
		default:
			t.Errorf("agent environment variable %s reached the devcontainer CLI", k)
		}
	}

	if got := strings.TrimSpace(run.read(t, "override")); got != "readable" {
		t.Errorf("the Docker user could not read the override file: %s", got)
	}
	if !run.bootLog.has("devcontainer_cli_user") {
		t.Errorf("boot log lacks the Docker-user notice; entries: %v", run.bootLog.entries)
	}
	if !strings.HasPrefix(run.buildErr, devcontainerUserNotice) {
		t.Errorf("build error log should open with the notice; got:\n%s", run.buildErr)
	}
}

// When the default image fails as well, the workspace's error itself carries the notice.
func TestRootlessNode_WorkspaceErrorCarriesNoticeWhenBothBuildsFail(t *testing.T) {
	requireRootForDevcontainerUser(t)
	run := runRootlessRepository(t, true)
	if run.err == nil {
		t.Fatal("want an error when the repository and the default image both fail")
	}
	if !strings.Contains(run.err.Error(), "default image failed") && !strings.Contains(run.err.Error(), "fallback also failed") {
		t.Fatalf("liveness: the error should come from the failed fallback; got %v", run.err)
	}
	if !strings.Contains(run.err.Error(), devcontainerUserNotice) {
		t.Fatalf("workspace error lacks the notice: %v", run.err)
	}
}

// Option A's known limit, tracked by idea 01MB0BV7W8SAPRQ62Z26CJPD12: the clone stays root's, so
// an initializeCommand running as the Docker user cannot write in it. When option B ships, this
// test changes to assert the write lands.
func TestRootlessNode_InitializeCommandCannotWriteRepository_Pending01MB0BV7W8SAPRQ62Z26CJPD12(t *testing.T) {
	requireRootForDevcontainerUser(t)
	run := runRootlessRepository(t, false)
	if got := strings.TrimSpace(run.read(t, "write")); got != "refused" {
		t.Fatalf("initializeCommand write = %q; if option B shipped, update this test", got)
	}
}

func TestGrantToDevcontainerUser_ChownsTheTree(t *testing.T) {
	nobody := requireRootForDevcontainerUser(t)
	uid, _ := strconv.Atoi(nobody.Uid)
	root := t.TempDir()
	nested := filepath.Join(root, "a", "b")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nested, "f"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := &config.Config{Docker: config.DockerConfig{Mode: config.DockerModeRootless, RootlessUser: "nobody"}}
	if err := grantToDevcontainerUser(cfg, root); err != nil {
		t.Fatalf("grant: %v", err)
	}
	for _, p := range []string{root, filepath.Join(root, "a"), nested, filepath.Join(nested, "f")} {
		info, err := os.Lstat(p)
		if err != nil {
			t.Fatal(err)
		}
		if got := info.Sys().(*syscall.Stat_t).Uid; int(got) != uid {
			t.Errorf("%s owned by %d, want %d", p, got, uid)
		}
	}
}
