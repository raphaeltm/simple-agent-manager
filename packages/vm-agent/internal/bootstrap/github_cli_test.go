package bootstrap

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/aptlock"
	"github.com/workspace/vm-agent/internal/config"
)

// fakeDockerForGitHubCLI puts a docker on PATH that reports one devcontainer, answers
// `which gh` with whichGhStatus, records every exec into log, and exits the install script
// with installStatus. installStatus hangInstall makes the install run until it is killed.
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
  *"cli.github.com"*) ` + installBody(installStatus) + ` ;;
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

const hangInstall = -1

func installBody(status int) string {
	if status == hangInstall {
		// exec, so no child keeps the output pipe open after the process is killed.
		return "exec sleep 30"
	}
	return `echo "install output"; exit ` + itoa(status)
}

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

// The install script itself, run by a real sh, rechecks for gh after taking the package lock
// and skips apt when gh is there (a concurrent setup installed it while this one waited).
func TestGitHubCLIInstallScriptSkipsAptWhenGhIsAlreadyThere(t *testing.T) {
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
	// Every tool the install branch calls is faked, so a regression touches nothing on the
	// host and fails on the marker, not on a permission error.
	for _, tool := range []string{"apt-get", "rm", "wget", "tee", "chmod", "dpkg"} {
		if err := os.WriteFile(filepath.Join(bin, tool), []byte("#!/bin/sh\ntouch "+marker+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// The lock prelude creates its directory with mkdir, so mkdir cannot be the marker.
	if err := os.WriteFile(filepath.Join(bin, "mkdir"), []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if out, err := runShell(t, script, bin); err != nil {
		t.Fatalf("install script failed: %v: %s", err, out)
	}
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("the script ran apt although gh was already installed")
	}
}

// With a deadline, the install's docker argv runs the script under the container's timeout
// for the time the attempt has left.
func TestEnsureGitHubCLIBoundsTheInstallByTheAttemptDeadline(t *testing.T) {
	log := fakeDockerForGitHubCLI(t, 1, 0)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if _, err := EnsureGitHubCLI(ctx, gitHubCLITestConfig()); err != nil {
		t.Fatal(err)
	}
	match := regexp.MustCompile(`exec timeout -k 10 "\$1" sh -c "\$2".* sh ([0-9]+) set -e`).FindStringSubmatch(readDockerLog(t, log))
	if match == nil {
		t.Fatalf("install was not bounded by the attempt deadline: %s", readDockerLog(t, log))
	}
	if seconds, _ := strconv.Atoi(match[1]); seconds < 30 || seconds > 60 {
		t.Fatalf("install bounded by %d seconds, want the ~60 the attempt has left", seconds)
	}
}

// The wrapper, run by a real sh, stops a stuck script at the deadline, and runs the script
// unbounded when the container has no timeout.
func TestBoundedInContainerScriptStopsAStuckInstall(t *testing.T) {
	if _, err := exec.LookPath("timeout"); err != nil {
		t.Skip("timeout not available")
	}
	start := time.Now()
	err := exec.Command("/bin/sh", "-c", boundedInContainerScript, "sh", "1", "sleep 30").Run()
	if err == nil {
		t.Fatal("a stuck script was reported as finished")
	}
	if elapsed := time.Since(start); elapsed > 15*time.Second {
		t.Fatalf("the stuck script ran %s past a 1 second bound", elapsed)
	}

	t.Run("no timeout in the container", func(t *testing.T) {
		bin := t.TempDir()
		for _, tool := range []string{"sh", "touch"} {
			path, err := exec.LookPath(tool)
			if err != nil {
				t.Skip(tool + " not available")
			}
			if err := os.Symlink(path, filepath.Join(bin, tool)); err != nil {
				t.Fatal(err)
			}
		}
		marker := filepath.Join(t.TempDir(), "ran")
		cmd := exec.Command("/bin/sh", "-c", boundedInContainerScript, "sh", "1", "touch "+marker)
		cmd.Env = []string{"PATH=" + bin}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("script failed without timeout: %v: %s", err, out)
		}
		if _, err := os.Stat(marker); err != nil {
			t.Fatal("script did not run without timeout")
		}
	})
}

// Cancelling the attempt kills the real install's docker exec: EnsureGitHubCLI returns
// promptly with an error instead of waiting for the install to end.
func TestEnsureGitHubCLICancelStopsTheRunningInstall(t *testing.T) {
	log := fakeDockerForGitHubCLI(t, 1, hangInstall)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := EnsureGitHubCLI(ctx, gitHubCLITestConfig())
		done <- err
	}()
	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(readDockerLog(t, log), "cli.github.com") {
		if time.Now().After(deadline) {
			t.Fatal("the install never started")
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("a cancelled install was reported as finished")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("cancelling did not stop the running install")
	}
}
