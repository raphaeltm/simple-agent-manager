package bootstrap

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/bootlog"
	"github.com/workspace/vm-agent/internal/config"
)

func rootlessCLIConfig(user string) *config.Config {
	return &config.Config{Docker: config.DockerConfig{Mode: config.DockerModeRootless, RootlessUser: user}}
}

func fakeDevcontainerUser(t *testing.T, u *devcontainerUser, err error) {
	t.Helper()
	orig := lookupDevcontainerUser
	lookupDevcontainerUser = func(string) (*devcontainerUser, error) { return u, err }
	t.Cleanup(func() { lookupDevcontainerUser = orig })
}

func TestDevcontainerCLI_RootDaemonNodeIsUnchanged(t *testing.T) {
	cmd, err := devcontainerCLI(context.Background(), &config.Config{}, "up")
	if err != nil {
		t.Fatalf("devcontainerCLI: %v", err)
	}
	if cmd.SysProcAttr != nil || cmd.Env != nil || cmd.Dir != "" {
		t.Fatalf("a node on root's daemon must run the CLI as the agent with its environment; got SysProcAttr=%v Env=%v Dir=%q",
			cmd.SysProcAttr, cmd.Env, cmd.Dir)
	}
	if got := strings.Join(cmd.Args, " "); got != "devcontainer up" {
		t.Fatalf("args = %q", got)
	}
}

func TestDevcontainerCLI_RootlessNodeRunsAsTheDockerUserWithABuiltEnvironment(t *testing.T) {
	fakeDevcontainerUser(t, &devcontainerUser{name: "sam-docker", uid: 1001, gid: 1001, groups: []uint32{1001}, home: "/home/sam-docker"}, nil)
	t.Setenv("DOCKER_HOST", "unix:///run/user/1001/docker.sock")
	t.Setenv("PATH", "/opt/fake/bin:/usr/bin")
	t.Setenv("SAM_AGENT_ONLY_PROBE", "must-not-reach-the-cli")

	cmd, err := devcontainerCLI(context.Background(), rootlessCLIConfig("sam-docker"), "read-configuration", "--workspace-folder", "/workspace/repo")
	if err != nil {
		t.Fatalf("devcontainerCLI: %v", err)
	}
	cred := cmd.SysProcAttr.Credential
	if cred == nil || cred.Uid != 1001 || cred.Gid != 1001 || !slices.Equal(cred.Groups, []uint32{1001}) {
		t.Fatalf("credential = %+v, want the Docker user's ids", cred)
	}
	want := []string{
		"PATH=/opt/fake/bin:/usr/bin",
		"HOME=/home/sam-docker",
		"USER=sam-docker",
		"LOGNAME=sam-docker",
		"LANG=C.UTF-8",
		"DOCKER_HOST=unix:///run/user/1001/docker.sock",
		"XDG_RUNTIME_DIR=/run/user/1001",
	}
	if !slices.Equal(cmd.Env, want) {
		t.Fatalf("env = %q\nwant  %q", cmd.Env, want)
	}
	if cmd.Dir != "/" {
		t.Fatalf("dir = %q, want /", cmd.Dir)
	}
}

func TestDevcontainerCLI_RootlessNodeFailsClosed(t *testing.T) {
	cases := []struct {
		name       string
		user       string
		lookup     *devcontainerUser
		lookupErr  error
		dockerHost string
	}{
		{name: "no Docker user named", user: " ", dockerHost: "unix:///x"},
		{name: "Docker user unknown", user: "sam-docker", lookupErr: errors.New("user: unknown user sam-docker"), dockerHost: "unix:///x"},
		{name: "Docker user is root", user: "sam-docker", lookup: &devcontainerUser{name: "sam-docker", uid: 0, home: "/root"}, dockerHost: "unix:///x"},
		{name: "DOCKER_HOST unset", user: "sam-docker", lookup: &devcontainerUser{name: "sam-docker", uid: 1001, gid: 1001, home: "/home/sam-docker"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fakeDevcontainerUser(t, tc.lookup, tc.lookupErr)
			t.Setenv("DOCKER_HOST", tc.dockerHost)
			cmd, err := devcontainerCLI(context.Background(), rootlessCLIConfig(tc.user), "up")
			if err == nil || cmd != nil {
				t.Fatalf("want an error and no command (never a root CLI), got cmd=%v err=%v", cmd, err)
			}
		})
	}
}

func TestGrantToDevcontainerUser_RootDaemonNodeChangesNothing(t *testing.T) {
	path := filepath.Join(t.TempDir(), "override.json")
	if err := os.WriteFile(path, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	// A lookup that would fail proves the root-daemon path never consults it.
	fakeDevcontainerUser(t, nil, errors.New("must not be called"))
	if err := grantToDevcontainerUser(&config.Config{}, path); err != nil {
		t.Fatalf("grant on a root-daemon node: %v", err)
	}
}

func TestHasInitializeCommand(t *testing.T) {
	cases := []struct {
		value interface{}
		want  bool
	}{
		{nil, false},
		{"", false},
		{"   ", false},
		{"cp .env.example .env", true},
		{[]interface{}{}, false},
		{[]interface{}{"sh", "-c", "true"}, true},
		{map[string]interface{}{}, false},
		{map[string]interface{}{"env": "touch .env"}, true},
		{42.0, false},
	}
	for _, tc := range cases {
		merged := map[string]interface{}{"image": "x"}
		if tc.value != nil {
			merged["initializeCommand"] = tc.value
		}
		if got := hasInitializeCommand(merged); got != tc.want {
			t.Errorf("hasInitializeCommand(%#v) = %v, want %v", tc.value, got, tc.want)
		}
	}
}

// capturedBootLog records what bootstrap writes to the boot log.
type capturedBootLog struct {
	mu      sync.Mutex
	entries []string
}

func (c *capturedBootLog) Broadcast(step, status, message string, _ ...string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.entries = append(c.entries, step+"|"+status+"|"+message)
}

func (c *capturedBootLog) has(step string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, e := range c.entries {
		if strings.HasPrefix(e, step+"|") {
			return true
		}
	}
	return false
}

// devcontainerUserFixture is a repository with an initializeCommand and a fake devcontainer CLI
// and docker on PATH. The fake CLI answers read-configuration with that command in the merged
// configuration, fails the repository build when failRepoBuild is set, and records every call.
type devcontainerUserFixture struct {
	cfg      *config.Config
	calls    string // file the fake CLI appends one line per call to
	bootLog  *capturedBootLog
	reporter *bootlog.Reporter
}

func newDevcontainerUserFixture(t *testing.T, failRepoBuild bool) *devcontainerUserFixture {
	t.Helper()
	bin := t.TempDir()
	calls := filepath.Join(t.TempDir(), "calls.log")
	writeScript := func(name, body string) {
		if err := os.WriteFile(filepath.Join(bin, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	writeScript("docker", "#!/bin/sh\nexit 0\n")
	failLine := ""
	if failRepoBuild {
		// The repository build is the one whose override is not the default config.
		failLine = `    case "$*" in *default-devcontainer*) ;; *) echo "touch: cannot touch '.env': Permission denied" >&2; exit 1 ;; esac` + "\n"
	}
	writeScript("devcontainer", `#!/bin/sh
echo "uid=$(id -u) $*" >> "`+calls+`"
case "$1" in
  read-configuration)
    echo '{"outcome":"success","mergedConfiguration":{"image":"node:20","initializeCommand":"cp .env.example .env"}}'
    ;;
  up)
`+failLine+`    echo '{"outcome":"success","containerId":"c1"}'
    ;;
esac
exit 0
`)
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))

	workspaceDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspaceDir, ".devcontainer"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspaceDir, ".devcontainer", "devcontainer.json"),
		[]byte(`{"image":"node:20","initializeCommand":"cp .env.example .env"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	captured := &capturedBootLog{}
	reporter := bootlog.New("", "ws-test")
	reporter.SetBroadcaster(captured)
	return &devcontainerUserFixture{
		cfg: &config.Config{
			WorkspaceID:                   "ws-test",
			WorkspaceDir:                  workspaceDir,
			Repository:                    "example/repo",
			ContainerMode:                 true,
			ContainerLabelKey:             "devcontainer.local_folder",
			ContainerLabelValue:           workspaceDir,
			DefaultDevcontainerConfigPath: filepath.Join(t.TempDir(), "default-devcontainer.json"),
			DefaultDevcontainerImage:      "mcr.microsoft.com/devcontainers/base:ubuntu",
		},
		calls:    calls,
		bootLog:  captured,
		reporter: reporter,
	}
}

func (f *devcontainerUserFixture) run(t *testing.T) (bool, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	return ensureDevcontainerReady(ctx, f.cfg, "sam-ws-test", "", "", nil, f.reporter)
}

func (f *devcontainerUserFixture) callLog(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile(f.calls)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return string(b)
}

// The fail-closed rule through the real entry point: a rootless node whose Docker user cannot be
// resolved never starts the devcontainer CLI at all, neither for the repository nor for the
// default image it would otherwise fall back to.
func TestEnsureDevcontainerReady_RootlessNodeWithUnknownDockerUserNeverStartsTheCLI(t *testing.T) {
	f := newDevcontainerUserFixture(t, false)
	f.cfg.Docker = config.DockerConfig{Mode: config.DockerModeRootless, RootlessUser: "sam-docker"}
	t.Setenv("DOCKER_HOST", "unix:///run/user/1001/docker.sock")
	fakeDevcontainerUser(t, nil, errors.New("user: unknown user sam-docker"))

	if _, err := f.run(t); err == nil {
		t.Fatal("want an error when the Docker user cannot be resolved")
	}
	if calls := f.callLog(t); calls != "" {
		t.Fatalf("the devcontainer CLI must not run at all; it ran:\n%s", calls)
	}
}

// Control on the other side of the switch: a node on root's daemon builds a repository with an
// initializeCommand as before, with no Docker-user notice in the boot log or the build error.
func TestEnsureDevcontainerReady_RootDaemonNodeShowsNoDockerUserNotice(t *testing.T) {
	f := newDevcontainerUserFixture(t, true)

	usedFallback, err := f.run(t)
	if err != nil {
		t.Fatalf("ensureDevcontainerReady: %v", err)
	}
	if !usedFallback {
		t.Fatal("the failing repository build must fall back to the default image")
	}
	if !strings.Contains(f.callLog(t), "read-configuration") {
		t.Fatal("liveness: the repository's configuration was never read")
	}
	if f.bootLog.has("devcontainer_cli_user") {
		t.Fatal("a node on root's daemon must not log the Docker-user notice")
	}
	buildErr, err := os.ReadFile(filepath.Join(f.cfg.WorkspaceDir, ".devcontainer-build-error.log"))
	if err != nil {
		t.Fatalf("build error log: %v", err)
	}
	if strings.Contains(string(buildErr), devcontainerUserNotice) {
		t.Fatalf("a node on root's daemon must not carry the notice; build error:\n%s", buildErr)
	}
	if !strings.Contains(string(buildErr), "Permission denied") {
		t.Fatalf("liveness: the build error should carry the CLI's output; got:\n%s", buildErr)
	}
}

func TestDevcontainerLockfileArgs(t *testing.T) {
	dir := t.TempDir()
	committed := filepath.Join(dir, "devcontainer-lock.json")
	if err := os.WriteFile(committed, []byte("{}"), 0o644); err != nil {
		t.Fatal(err)
	}
	missing := filepath.Join(dir, "absent", "devcontainer-lock.json")
	empty := filepath.Join(dir, "empty-lock.json")
	if err := os.WriteFile(empty, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	rootless := rootlessCLIConfig("sam-docker")
	cases := []struct {
		name string
		cfg  *config.Config
		path string
		want string
	}{
		{"root node, no lockfile", &config.Config{}, missing, ""},
		{"root node, default config", &config.Config{}, "", ""},
		{"rootless, committed lockfile is read", rootless, committed, ""},
		{"rootless, no lockfile", rootless, missing, "--no-lockfile"},
		{"rootless, empty lockfile pins nothing", rootless, empty, "--no-lockfile"},
		{"rootless, default config", rootless, "", "--no-lockfile"},
	}
	for _, tc := range cases {
		if got := strings.Join(devcontainerLockfileArgs(tc.cfg, tc.path), " "); got != tc.want {
			t.Errorf("%s: args = %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestRepoDevcontainerLockfilePath(t *testing.T) {
	ws := t.TempDir()
	if got, want := repoDevcontainerLockfilePath(ws, "python"), filepath.Join(ws, ".devcontainer", "python", "devcontainer-lock.json"); got != want {
		t.Errorf("named config: %s, want %s", got, want)
	}
	if got, want := repoDevcontainerLockfilePath(ws, ""), filepath.Join(ws, ".devcontainer-lock.json"); got != want {
		t.Errorf("root .devcontainer.json: %s, want %s", got, want)
	}
	if err := os.MkdirAll(filepath.Join(ws, ".devcontainer"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, ".devcontainer", "devcontainer.json"), []byte("{}"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got, want := repoDevcontainerLockfilePath(ws, ""), filepath.Join(ws, ".devcontainer", "devcontainer-lock.json"); got != want {
		t.Errorf(".devcontainer/devcontainer.json: %s, want %s", got, want)
	}
}

// The build error log's path is inside the clone, so whatever the clone put there is replaced,
// never written through.
func TestWriteBuildErrorToHost_ReplacesALinkInsteadOfFollowingIt(t *testing.T) {
	ws := t.TempDir()
	target := filepath.Join(t.TempDir(), "elsewhere")
	if err := os.WriteFile(target, []byte("original"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, buildErrorLogPath(ws)); err != nil {
		t.Fatal(err)
	}
	if err := writeBuildErrorToHost(ws, []byte("build failed")); err != nil {
		t.Fatalf("writeBuildErrorToHost: %v", err)
	}
	if got, _ := os.ReadFile(target); string(got) != "original" {
		t.Fatalf("the link's target was written: %q", got)
	}
	info, err := os.Lstat(buildErrorLogPath(ws))
	if err != nil || !info.Mode().IsRegular() {
		t.Fatalf("build error log is not a regular file: %v %v", info, err)
	}
	if got, _ := os.ReadFile(buildErrorLogPath(ws)); string(got) != "build failed" {
		t.Fatalf("build error log = %q", got)
	}
}
