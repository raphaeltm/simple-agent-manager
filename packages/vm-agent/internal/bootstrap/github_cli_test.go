package bootstrap

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/aptlock"
	"github.com/workspace/vm-agent/internal/config"
)

// fakeDockerForGitHubCLI puts a docker on PATH that reports one devcontainer, answers
// `which gh` with whichGhStatus, records every exec into log, and exits the install script
// with installStatus.
func fakeDockerForGitHubCLI(t *testing.T, whichGhStatus, installStatus int) string {
	t.Helper()
	bin := t.TempDir()
	log := filepath.Join(t.TempDir(), "docker.log")
	script := `#!/bin/sh
echo "$*" >> "` + log + `"
case "$1" in
  ps) printf 'container-1\t2026-12-27 10:00:00 +0000 UTC\n'; exit 0 ;;
esac
case "$*" in
  *"which gh"*) exit ` + itoa(whichGhStatus) + ` ;;
  *"cli.github.com"*) echo "install output"; exit ` + itoa(installStatus) + ` ;;
esac
exit 0
`
	if err := os.WriteFile(filepath.Join(bin, "docker"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	t.Setenv("SAM_DOCKER_CLI_PATH", filepath.Join(bin, "docker"))
	return log
}

func itoa(v int) string { return strconv.Itoa(v) }

func runShell(t *testing.T, script, bin string) ([]byte, error) {
	t.Helper()
	cmd := exec.Command("/bin/sh", "-c", script)
	cmd.Env = append(os.Environ(), "PATH="+bin+":"+os.Getenv("PATH"))
	return cmd.CombinedOutput()
}

func gitHubCLITestConfig() *config.Config {
	return &config.Config{
		Repository:          "https://github.com/acme/widgets",
		ContainerLabelKey:   "devcontainer.local_folder",
		ContainerLabelValue: "/workspace/ws-1",
	}
}

func readDockerLog(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return string(raw)
}

func TestEnsureGitHubCLISkipsInstallWhenContainerAlreadyHasGh(t *testing.T) {
	log := fakeDockerForGitHubCLI(t, 0, 0)
	outcome, err := EnsureGitHubCLI(context.Background(), gitHubCLITestConfig())
	if err != nil || outcome != GitHubCLIPresent {
		t.Fatalf("EnsureGitHubCLI() = %q, %v; want present", outcome, err)
	}
	calls := readDockerLog(t, log)
	if !strings.Contains(calls, "which gh") {
		t.Fatalf("the container was never asked for gh (liveness): %q", calls)
	}
	if strings.Contains(calls, "cli.github.com") {
		t.Fatalf("a container that has gh ran the install: %q", calls)
	}
}

func TestEnsureGitHubCLIInstallsUnderThePackageLock(t *testing.T) {
	log := fakeDockerForGitHubCLI(t, 1, 0)
	outcome, err := EnsureGitHubCLI(context.Background(), gitHubCLITestConfig())
	if err != nil || outcome != GitHubCLIInstalled {
		t.Fatalf("EnsureGitHubCLI() = %q, %v; want installed", outcome, err)
	}
	calls := readDockerLog(t, log)
	if !strings.Contains(calls, "exec -u root container-1 sh -c") || !strings.Contains(calls, "cli.github.com") {
		t.Fatalf("install did not run as root in the devcontainer: %q", calls)
	}
	if !strings.Contains(calls, "flock -w") {
		t.Fatalf("install does not take the container's package lock: %q", calls)
	}
}

func TestEnsureGitHubCLIReportsAFailedInstall(t *testing.T) {
	fakeDockerForGitHubCLI(t, 1, 3)
	outcome, err := EnsureGitHubCLI(context.Background(), gitHubCLITestConfig())
	if err == nil || outcome != "" {
		t.Fatalf("EnsureGitHubCLI() = %q, %v; want an error", outcome, err)
	}
	if !strings.Contains(err.Error(), "install output") {
		t.Fatalf("error does not carry the install output: %v", err)
	}
}

func TestEnsureGitHubCLISkipsNonGitHubRepositories(t *testing.T) {
	log := fakeDockerForGitHubCLI(t, 1, 0)
	cfg := gitHubCLITestConfig()
	cfg.Repository = "https://gitlab.com/acme/widgets"
	outcome, err := EnsureGitHubCLI(context.Background(), cfg)
	if err != nil || outcome != GitHubCLISkipped {
		t.Fatalf("EnsureGitHubCLI() = %q, %v; want skipped", outcome, err)
	}
	if calls := readDockerLog(t, log); calls != "" {
		t.Fatalf("a non-GitHub workspace ran docker: %q", calls)
	}
}

// The install script itself, run by a real sh, waits for the package lock and then skips
// the install when gh appeared while it waited.
func TestGitHubCLIInstallScriptWaitsForTheLockAndRechecksGh(t *testing.T) {
	if _, err := os.Stat("/usr/bin/flock"); err != nil {
		t.Skip("flock not available")
	}
	lockDir := t.TempDir()
	script := strings.ReplaceAll(gitHubCLIInstallScript, "/var/lock", lockDir)
	if !strings.Contains(script, lockDir) || !strings.HasPrefix(script, "set -e\n"+strings.ReplaceAll(aptlock.Prelude, "/var/lock", lockDir)) {
		t.Fatal("test could not redirect the lock")
	}
	bin := t.TempDir()
	// gh on PATH: the script must exit before touching apt.
	if err := os.WriteFile(filepath.Join(bin, "gh"), []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(t.TempDir(), "apt-ran")
	if err := os.WriteFile(filepath.Join(bin, "apt-get"), []byte("#!/bin/sh\ntouch "+marker+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if out, err := runShell(t, script, bin); err != nil {
		t.Fatalf("install script failed: %v: %s", err, out)
	}
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("the script ran apt although gh was already installed")
	}
}
