//go:build linux

package bootstrap

import (
	"context"
	"fmt"
	"os"
	"os/exec"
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
type rootlessOptions struct {
	failDefault bool // the default image fails too
	lockfile    bool // the repository has a committed Features lockfile
	noConfig    bool // the repository has no devcontainer configuration: the lightweight path
	// credentialOnly starts the repository with no volume, so the agent writes only a
	// credential-helper override for the CLI.
	credentialOnly bool
}

func runRootlessRepository(t *testing.T, opts rootlessOptions) rootlessRun {
	t.Helper()
	bin := sharedTempDir(t, 0o755)
	record := sharedTempDir(t, 0o777)
	if err := os.WriteFile(filepath.Join(bin, "docker"), []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	fake := `#!/bin/sh
rec="` + record + `"
echo "uid=$(id -u) groups=$(id -G) $1" >> "$rec/calls.log"
[ "$1" = up ] && echo "$*" >> "$rec/up-args.log"
case "$1" in
  read-configuration)
    env | cut -d= -f1 | sort > "$rec/env.keys"
    echo '{"outcome":"success","mergedConfiguration":{"image":"node:20","initializeCommand":"touch .env"}}'
    exit 0
    ;;
  up)
    ws=""; ov=""; nolock=""
    for a; do
      [ "$a" = --no-lockfile ] && nolock=1
      [ "$prev" = --workspace-folder ] && ws="$a"
      [ "$prev" = --override-config ] && ov="$a"
      prev="$a"
    done
    # Like the real CLI, write the Features lockfile beside the repository's configuration
    # unless told not to; the clone is root's, so as the Docker user this fails.
    if [ -z "$nolock" ] && [ ! -e "$ws/.devcontainer/devcontainer-lock.json" ]; then
      if ! : > "$ws/.devcontainer/devcontainer-lock.json" 2>/dev/null; then
        echo "EACCES: permission denied, open '$ws/.devcontainer/devcontainer-lock.json'" >&2
        exit 1
      fi
    fi
    case "$*" in *default-devcontainer*)
      if [ -e "$rec/fail-default" ]; then echo "default image failed" >&2; exit 1; fi
      echo '{"outcome":"success","containerId":"c1"}'; exit 0 ;;
    esac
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
	if opts.failDefault {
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
	if !opts.noConfig {
		if err := os.WriteFile(filepath.Join(workspaceDir, ".devcontainer", "devcontainer.json"),
			[]byte(`{"image":"node:20","initializeCommand":"touch .env"}`), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if opts.lockfile {
		if err := os.WriteFile(filepath.Join(workspaceDir, ".devcontainer", "devcontainer-lock.json"), []byte("{}\n"), 0o644); err != nil {
			t.Fatal(err)
		}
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
	volumeName, credHelperHostPath := "sam-ws-test", ""
	if opts.credentialOnly {
		volumeName, credHelperHostPath = "", "/var/lib/sam/git-credential-helper"
	}
	_, err := ensureDevcontainerReady(ctx, cfg, volumeName, credHelperHostPath, "", nil, reporter)
	buildErr, _ := os.ReadFile(filepath.Join(workspaceDir, ".devcontainer-build-error.log"))
	return rootlessRun{err: err, record: record, bootLog: captured, buildErr: string(buildErr)}
}

func TestRootlessNode_DevcontainerCLIRunsAsTheDockerUserAndExplainsInitializeCommand(t *testing.T) {
	nobody := requireRootForDevcontainerUser(t)
	run := runRootlessRepository(t, rootlessOptions{})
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
	run := runRootlessRepository(t, rootlessOptions{failDefault: true})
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
	run := runRootlessRepository(t, rootlessOptions{})
	if got := strings.TrimSpace(run.read(t, "write")); got != "refused" {
		t.Fatalf("initializeCommand write = %q; if option B shipped, update this test", got)
	}
}

// asUser runs argv as u and reports whether it succeeded, with its output.
func asUser(t *testing.T, u *user.User, argv ...string) (bool, string) {
	t.Helper()
	uid, _ := strconv.Atoi(u.Uid)
	gid, _ := strconv.Atoi(u.Gid)
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir = "/"
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid), Groups: []uint32{uint32(gid)}}}
	out, err := cmd.CombinedOutput()
	return err == nil, string(out)
}

// The Docker user can read what is granted, through a folder root created 0700, and can change
// none of it.
func TestGrantToDevcontainerUser_ReadableNotWritableThroughAClosedParent(t *testing.T) {
	nobody := requireRootForDevcontainerUser(t)
	cfg := &config.Config{Docker: config.DockerConfig{Mode: config.DockerModeRootless, RootlessUser: "nobody"}}
	parent := filepath.Join(sharedTempDir(t, 0o755), "cache")
	if err := os.Mkdir(parent, 0o700); err != nil {
		t.Fatal(err)
	}
	granted := filepath.Join(parent, "restore-1")
	nested := filepath.Join(granted, "blobs")
	if err := os.MkdirAll(nested, 0o700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(nested, "f")
	if err := os.WriteFile(file, []byte("layer"), 0o600); err != nil {
		t.Fatal(err)
	}
	if ok, _ := asUser(t, nobody, "cat", file); ok {
		t.Fatal("precondition: the Docker user must not read the file before the grant")
	}

	if err := openFolderToDevcontainerUser(cfg, parent); err != nil {
		t.Fatalf("open parent: %v", err)
	}
	if err := grantToDevcontainerUser(cfg, granted); err != nil {
		t.Fatalf("grant: %v", err)
	}
	if ok, out := asUser(t, nobody, "cat", file); !ok || out != "layer" {
		t.Fatalf("the Docker user cannot read the granted file: %q", out)
	}
	if ok, _ := asUser(t, nobody, "ls", parent); ok {
		t.Error("the Docker user can list the opened parent; it should only pass through it")
	}
	for _, p := range []string{granted, nested, file} {
		info, err := os.Lstat(p)
		if err != nil {
			t.Fatal(err)
		}
		if owner := info.Sys().(*syscall.Stat_t).Uid; owner != 0 {
			t.Errorf("%s owned by %d; root must keep ownership", p, owner)
		}
	}
	if ok, _ := asUser(t, nobody, "sh", "-c", "echo x >> "+file); ok {
		t.Error("the Docker user could write a granted file")
	}
	if ok, _ := asUser(t, nobody, "touch", filepath.Join(nested, "new")); ok {
		t.Error("the Docker user could add a file to a granted folder")
	}
}

func TestOpenFolderToDevcontainerUser_FailsWhenAnAncestorIsClosed(t *testing.T) {
	requireRootForDevcontainerUser(t)
	cfg := &config.Config{Docker: config.DockerConfig{Mode: config.DockerModeRootless, RootlessUser: "nobody"}}
	closed := sharedTempDir(t, 0o700)
	dir := filepath.Join(closed, "cache")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := openFolderToDevcontainerUser(cfg, dir); err == nil {
		t.Fatal("want an error: the Docker user could not pass the closed ancestor")
	}
}

// openTempTree makes path and its folders below the temp root passable by others, so the Docker
// user can reach a fixture t.TempDir created 0700.
func openTempTree(t *testing.T, path string, mode os.FileMode) {
	t.Helper()
	tmp := filepath.Clean(os.TempDir())
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
	for p := filepath.Dir(path); p != tmp && p != filepath.Dir(p); p = filepath.Dir(p) {
		if err := os.Chmod(p, 0o755); err != nil {
			t.Fatal(err)
		}
	}
}

// Through the real workspace preparation: on a rootless node the stored image restored from the
// control plane is read by the devcontainer CLI running as the Docker user. The fake CLI fails a
// build whose cache source it cannot read, and the agent then retries without the cache.
func TestRootlessNode_DevcontainerCLIReadsTheRestoredCache(t *testing.T) {
	requireRootForDevcontainerUser(t)
	// Like buildx, lock the cache for writing before importing it; a failed lock means the
	// cache is skipped, which the fake reports as a build that did not use it.
	n := newCacheNode(t, `if [ -n "$CACHED" ] && ! : >> "$source/index.json.lock" 2>/dev/null; then CACHED=; echo uncached >> "$STATE/up"; fi
echo c1 > "$STATE/running"; echo c1 > "$STATE/created"`)
	n.cfg.Docker = config.DockerConfig{Mode: config.DockerModeRootless, RootlessUser: "nobody"}
	t.Setenv("DOCKER_HOST", "unix:///run/user/65534/docker.sock")
	openTempTree(t, n.state, 0o777)
	openTempTree(t, filepath.Dir(n.cacheDir), 0o755)
	openTempTree(t, n.cfg.WorkspaceDir, 0o755)
	openTempTree(t, filepath.Dir(n.cfg.DefaultDevcontainerConfigPath), 0o755)
	for _, dir := range filepath.SplitList(os.Getenv("PATH"))[:1] {
		openTempTree(t, dir, 0o755)
	}
	if err := os.Chmod(filepath.Join(n.cfg.WorkspaceDir, ".devcontainer.json"), 0o644); err != nil {
		t.Fatal(err)
	}

	if recovery, _ := n.prepare(t, nil); recovery {
		t.Fatal("the workspace fell back to the default image")
	}
	if got := fmt.Sprint(n.builds(t)); got != "[true]" {
		t.Fatalf("builds with the stored image = %s, want one build that read it", got)
	}
	assertNoRestoredFiles(t, n.cacheDir)
}

// Features lockfiles: the CLI never tries to write one it cannot, and a committed one is still
// read, so its pins hold.
func TestRootlessNode_LockfileWritingIsOffUnlessTheRepositoryHasOne(t *testing.T) {
	requireRootForDevcontainerUser(t)
	upArgs := func(run rootlessRun) (repo, fallback string) {
		for _, line := range strings.Split(strings.TrimSpace(run.read(t, "up-args.log")), "\n") {
			if strings.Contains(line, "default-devcontainer") {
				fallback = line
			} else {
				repo = line
			}
		}
		if repo == "" || fallback == "" {
			t.Fatalf("liveness: want a repository build and a fallback build; got:\n%s", run.read(t, "up-args.log"))
		}
		return repo, fallback
	}

	without := runRootlessRepository(t, rootlessOptions{})
	if without.err != nil {
		t.Fatalf("no lockfile: %v", without.err)
	}
	repo, fallback := upArgs(without)
	if !strings.Contains(repo, "--no-lockfile") || !strings.Contains(fallback, "--no-lockfile") {
		t.Errorf("without a committed lockfile both builds must not write one:\nrepo: %s\nfallback: %s", repo, fallback)
	}

	with := runRootlessRepository(t, rootlessOptions{lockfile: true})
	if with.err != nil {
		t.Fatalf("committed lockfile: %v", with.err)
	}
	repo, fallback = upArgs(with)
	if strings.Contains(repo, "--no-lockfile") {
		t.Errorf("a committed lockfile must still be read: %s", repo)
	}
	if !strings.Contains(fallback, "--no-lockfile") {
		t.Errorf("the default image's build must not write a lockfile: %s", fallback)
	}
}

// A repository with no devcontainer configuration starts the default image on the lightweight
// path. That up runs as the Docker user too, and never tries to write a Features lockfile into
// the root-owned clone.
func TestRootlessNode_LightweightPathRunsAsTheDockerUserWithoutALockfile(t *testing.T) {
	nobody := requireRootForDevcontainerUser(t)
	run := runRootlessRepository(t, rootlessOptions{noConfig: true})
	if run.err != nil {
		t.Fatalf("ensureDevcontainerReady: %v", run.err)
	}
	calls := strings.Split(strings.TrimSpace(run.read(t, "calls.log")), "\n")
	ups := 0
	for _, line := range calls {
		fields := strings.Fields(line)
		if fields[len(fields)-1] == "up" {
			ups++
		}
		if fields[0] != "uid="+nobody.Uid {
			t.Errorf("devcontainer CLI ran as %s, want uid=%s: %q", fields[0], nobody.Uid, line)
		}
	}
	if ups != 1 {
		t.Fatalf("liveness: want exactly one up on the lightweight path; calls:\n%s", strings.Join(calls, "\n"))
	}
	upArgs := strings.TrimSpace(run.read(t, "up-args.log"))
	if !strings.Contains(upArgs, "default-devcontainer") {
		t.Errorf("the lightweight up should start the default image: %s", upArgs)
	}
	if !strings.Contains(upArgs, "--no-lockfile") {
		t.Errorf("the lightweight up must not write a lockfile into the clone: %s", upArgs)
	}
	if run.bootLog.has("devcontainer_cli_user") {
		t.Errorf("no initializeCommand ran, so the Docker-user notice should not show; entries: %v", run.bootLog.entries)
	}
}

// Without a volume the agent passes only a credential-helper override, written by root in the
// shared temp folder. The Docker user's CLI must be able to read it.
func TestRootlessNode_CredentialOnlyOverrideIsReadableByTheDockerUser(t *testing.T) {
	requireRootForDevcontainerUser(t)
	run := runRootlessRepository(t, rootlessOptions{credentialOnly: true})
	if !strings.Contains(run.read(t, "up-args.log"), "--override-config") {
		t.Fatalf("liveness: the repository build should carry the credential override; up:\n%s", run.read(t, "up-args.log"))
	}
	if got := strings.TrimSpace(run.read(t, "override")); got != "readable" {
		t.Errorf("the Docker user could not read the credential override: %s", got)
	}
}

// When the restored cache cannot be given to the Docker user (here a folder above it is closed),
// the repository is built without it, once, instead of failing a build on the cache.
func TestRootlessNode_CacheTheDockerUserCannotReachIsLeftOut(t *testing.T) {
	requireRootForDevcontainerUser(t)
	n := newCacheNode(t, `echo c1 > "$STATE/running"; echo c1 > "$STATE/created"`)
	n.cfg.Docker = config.DockerConfig{Mode: config.DockerModeRootless, RootlessUser: "nobody"}
	t.Setenv("DOCKER_HOST", "unix:///run/user/65534/docker.sock")
	openTempTree(t, n.state, 0o777)
	openTempTree(t, n.cfg.WorkspaceDir, 0o755)
	openTempTree(t, filepath.Dir(n.cfg.DefaultDevcontainerConfigPath), 0o755)
	for _, dir := range filepath.SplitList(os.Getenv("PATH"))[:1] {
		openTempTree(t, dir, 0o755)
	}
	if err := os.Chmod(filepath.Join(n.cfg.WorkspaceDir, ".devcontainer.json"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Close the folder that holds the cache; the openings above reach only their own paths.
	if err := os.Chmod(filepath.Dir(n.cacheDir), 0o700); err != nil {
		t.Fatal(err)
	}

	if recovery, _ := n.prepare(t, nil); recovery {
		t.Fatal("the workspace fell back to the default image")
	}
	if got := fmt.Sprint(n.builds(t)); got != "[false]" {
		t.Fatalf("builds with the stored image = %s, want one build without it", got)
	}
}

// A link in a granted tree is refused, not followed: chmod would otherwise open the file it
// points to.
func TestGrantToDevcontainerUser_RefusesALinkAndLeavesItsTargetAlone(t *testing.T) {
	requireRootForDevcontainerUser(t)
	cfg := &config.Config{Docker: config.DockerConfig{Mode: config.DockerModeRootless, RootlessUser: "nobody"}}
	target := filepath.Join(t.TempDir(), "secret")
	if err := os.WriteFile(target, []byte("root only"), 0o600); err != nil {
		t.Fatal(err)
	}
	granted := filepath.Join(t.TempDir(), "cache")
	if err := os.Mkdir(granted, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(granted, "a-file"), []byte("layer"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(granted, "link")); err != nil {
		t.Fatal(err)
	}

	err := grantToDevcontainerUser(cfg, granted)
	if err == nil || !strings.Contains(err.Error(), "not a regular file or directory") {
		t.Fatalf("want the link refused, got %v", err)
	}
	info, statErr := os.Stat(target)
	if statErr != nil {
		t.Fatal(statErr)
	}
	if info.Mode().Perm() != 0o600 {
		t.Errorf("the link's target became %v; it must stay 0600", info.Mode().Perm())
	}
	// Liveness: the walk did reach the folder before the link.
	if dir, _ := os.Stat(granted); dir.Mode().Perm() != 0o750 {
		t.Errorf("granted folder mode %v, want 0750", dir.Mode().Perm())
	}
}
