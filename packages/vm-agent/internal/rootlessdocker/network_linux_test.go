//go:build linux

package rootlessdocker

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/netns"
)

// hostWithChild points the pid file at pid, for a Docker user with uid.
func hostWithChild(t *testing.T, uid int, pid string) *Host {
	t.Helper()
	h := &Host{uid: uid, runDir: t.TempDir()}
	dir := filepath.Join(h.RuntimeDir(), "dockerd-rootless")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "child_pid"), []byte(pid+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return h
}

// startNamespacedChild starts a process in a user and network namespace of its own,
// created by this test's user, as RootlessKit's child is created by the Docker user.
func startNamespacedChild(t *testing.T) int {
	t.Helper()
	cmd := exec.Command("unshare", "--user", "--net", "sleep", "60")
	if err := cmd.Start(); err != nil {
		t.Skipf("cannot start a namespaced child: %v", err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	self, err := netns.Identify("/proc/self/ns/net")
	if err != nil {
		t.Fatal(err)
	}
	path := "/proc/" + strconv.Itoa(cmd.Process.Pid) + "/ns/net"
	for i := 0; i < 200; i++ {
		if got, err := netns.Identify(path); err == nil && got.ID != self.ID {
			return cmd.Process.Pid
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := cmd.Process.Signal(syscall.Signal(0)); err != nil {
		t.Skipf("namespaced child exited (user namespaces not permitted here): %v", err)
	}
	t.Skip("namespaced child never entered its own network namespace")
	return 0
}

func TestNetworkNamespaceOfTheDockerUsersChild(t *testing.T) {
	pid := startNamespacedChild(t)
	h := hostWithChild(t, os.Getuid(), strconv.Itoa(pid))
	got, err := h.NetworkNamespace()
	if err != nil {
		t.Fatalf("NetworkNamespace: %v", err)
	}
	want, err := netns.Identify("/proc/" + strconv.Itoa(pid) + "/ns/net")
	if err != nil {
		t.Fatal(err)
	}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

// A process of the Docker user that is still in the VM's own namespace (such as the
// network helper) must not be accepted: dialing there would reach the VM's network as
// root.
func TestNetworkNamespaceRefusesTheVMsOwnNamespace(t *testing.T) {
	startNamespacedChild(t) // skip where namespaces cannot be made, like the passing case
	h := hostWithChild(t, os.Getuid(), strconv.Itoa(os.Getpid()))
	_, err := h.NetworkNamespace()
	if !errors.Is(err, errNotDockerUserNamespace) {
		t.Fatalf("error = %v, want errNotDockerUserNamespace", err)
	}
}

// The VM's own namespace is refused twice over: as the agent's own, and because root's
// user namespace owns it. The test below covers the owner check on its own.

// The owner check alone, on a namespace that is not the agent's own: a user namespace
// created by another uid is refused.
func TestNamespaceOwnedByAnotherUserIsRefused(t *testing.T) {
	pid := startNamespacedChild(t)
	target, err := netns.Identify("/proc/" + strconv.Itoa(pid) + "/ns/net")
	if err != nil {
		t.Fatal(err)
	}
	if err := checkNamespaceOwner(target, os.Getuid()); err != nil {
		t.Fatalf("own user's namespace refused: %v", err)
	}
	if err := checkNamespaceOwner(target, os.Getuid()+1); !errors.Is(err, errNotDockerUserNamespace) {
		t.Fatalf("error = %v, want errNotDockerUserNamespace", err)
	}
}

func TestNetworkNamespaceRefusesAnotherUsersProcess(t *testing.T) {
	h := hostWithChild(t, os.Getuid()+1, strconv.Itoa(os.Getpid()))
	_, err := h.NetworkNamespace()
	if err == nil || !strings.Contains(err.Error(), "not the Docker user") {
		t.Fatalf("error = %v, want a refusal naming the Docker user", err)
	}
}

func TestNetworkNamespaceRefusesAnExitedChild(t *testing.T) {
	cmd := exec.Command("true")
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
	h := hostWithChild(t, os.Getuid(), strconv.Itoa(cmd.Process.Pid))
	if _, err := h.NetworkNamespace(); err == nil || !strings.Contains(err.Error(), "not running") {
		t.Fatalf("error = %v, want a refusal for an exited child", err)
	}
}

func TestNetworkNamespaceRefusesAMalformedPidFile(t *testing.T) {
	for _, pid := range []string{"", "1", "abc", "-4"} {
		h := hostWithChild(t, os.Getuid(), pid)
		if _, err := h.NetworkNamespace(); err == nil {
			t.Fatalf("pid file %q was accepted", pid)
		}
	}
}

func childPIDDir(t *testing.T, h *Host) string {
	t.Helper()
	dir := filepath.Join(h.RuntimeDir(), "dockerd-rootless")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestChildPIDReadsRootlessKitsChild(t *testing.T) {
	h := &Host{uid: os.Getuid(), runDir: t.TempDir()}
	dir := childPIDDir(t, h)
	if _, err := h.ChildPID(); err == nil {
		t.Fatal("missing child_pid must be an error")
	}
	for _, bad := range []string{"", "1", "abc"} {
		if err := os.WriteFile(filepath.Join(dir, "child_pid"), []byte(bad), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := h.ChildPID(); err == nil {
			t.Fatalf("child_pid %q must be refused", bad)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "child_pid"), []byte("4242\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if pid, err := h.ChildPID(); err != nil || pid != 4242 {
		t.Fatalf("ChildPID = %d, %v", pid, err)
	}
}

// The pid file is in a directory the Docker user controls and is read by root: a link
// to another file, a file of another owner, a fifo or an oversized file is refused,
// and the file's content never appears in the error.
func TestChildPIDRefusesFilesTheDockerUserCouldSubstitute(t *testing.T) {
	const secret = "not-a-pid-SECRET-VALUE"
	elsewhere := filepath.Join(t.TempDir(), "elsewhere")
	if err := os.WriteFile(elsewhere, []byte("4242\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cases := map[string]func(t *testing.T, path string){
		"link to a valid pid file": func(t *testing.T, path string) {
			if err := os.Symlink(elsewhere, path); err != nil {
				t.Fatal(err)
			}
		},
		"fifo": func(t *testing.T, path string) {
			if err := syscall.Mkfifo(path, 0o644); err != nil {
				t.Fatal(err)
			}
		},
		"oversized": func(t *testing.T, path string) {
			if err := os.WriteFile(path, []byte("4242\n"+strings.Repeat(" ", maxChildPIDFileSize)), 0o644); err != nil {
				t.Fatal(err)
			}
		},
		"secret content": func(t *testing.T, path string) {
			if err := os.WriteFile(path, []byte(secret), 0o644); err != nil {
				t.Fatal(err)
			}
		},
	}
	for name, make := range cases {
		t.Run(name, func(t *testing.T) {
			h := &Host{uid: os.Getuid(), runDir: t.TempDir()}
			make(t, filepath.Join(childPIDDir(t, h), "child_pid"))
			_, err := h.ChildPID()
			if err == nil {
				t.Fatal("accepted")
			}
			if strings.Contains(err.Error(), "SECRET") {
				t.Fatalf("error repeats the file content: %v", err)
			}
		})
	}
	t.Run("another owner", func(t *testing.T) {
		h := &Host{uid: os.Getuid() + 1, runDir: t.TempDir()}
		if err := os.WriteFile(filepath.Join(childPIDDir(t, h), "child_pid"), []byte("4242\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := h.ChildPID(); err == nil || !strings.Contains(err.Error(), "not the Docker user") {
			t.Fatalf("error = %v, want an owner refusal", err)
		}
	})
}
