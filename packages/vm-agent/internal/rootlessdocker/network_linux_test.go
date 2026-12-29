//go:build linux

package rootlessdocker

import (
	"context"
	"errors"
	"fmt"
	"net"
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

// namespaceFile is where RootlessKit's detached network namespace file is for h.
func namespaceFile(t *testing.T, h *Host) string {
	t.Helper()
	return filepath.Join(childPIDDir(t, h), "netns")
}

// startPlainChild starts a process of this test's user that is in no namespace of its
// own, and points h's pid file at it.
func startPlainChild(t *testing.T) *Host {
	t.Helper()
	cmd := exec.Command("sleep", "60")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	return hostWithChild(t, os.Getuid(), strconv.Itoa(cmd.Process.Pid))
}

// skipUnlessRequired skips a test that needs root or user namespaces, except in CI's
// root run (SAM_REQUIRE_ROOT_TESTS=1), where a missing prerequisite must fail rather
// than pass silently.
func skipUnlessRequired(t *testing.T, reason string) {
	t.Helper()
	if os.Getenv("SAM_REQUIRE_ROOT_TESTS") == "1" {
		t.Fatal(reason)
	}
	t.Skip(reason)
}

// startRootlessKitChild starts a process laid out like RootlessKit's child with
// --detach-netns: a user and mount namespace of this test's user, and a network
// namespace that exists only as the file bound at the namespace file path inside that
// mount namespace. script runs in the child after the file is bound, with $1 the file,
// and must end by exec'ing something long-running. It skips where user namespaces
// cannot be made, and where the namespace cannot be entered (that needs root).
func startRootlessKitChild(t *testing.T, script string) (*Host, int) {
	t.Helper()
	if os.Geteuid() != 0 {
		skipUnlessRequired(t, "entering another network namespace needs root, as the VM agent runs")
	}
	h := &Host{uid: os.Getuid(), runDir: t.TempDir()}
	file := namespaceFile(t, h)
	if err := os.WriteFile(file, nil, 0o400); err != nil {
		t.Fatal(err)
	}
	ready := filepath.Join(t.TempDir(), "ready")
	body := `set -e; unshare --net mount --bind /proc/self/ns/net "$1"; nsenter --net="$1" ip link set lo up; : > "$2"; ` + script
	cmd := exec.Command("unshare", "--user", "--map-root-user", "--mount", "--propagation", "private",
		"sh", "-c", body, "sh", file, ready)
	if err := cmd.Start(); err != nil {
		skipUnlessRequired(t, fmt.Sprintf("cannot start a namespaced child: %v", err))
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	for i := 0; i < 300; i++ {
		if _, err := os.Stat(ready); err == nil {
			if err := os.WriteFile(filepath.Join(filepath.Dir(file), "child_pid"), []byte(strconv.Itoa(cmd.Process.Pid)+"\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			return h, cmd.Process.Pid
		}
		if err := cmd.Process.Signal(syscall.Signal(0)); err != nil {
			skipUnlessRequired(t, fmt.Sprintf("namespaced child exited (user namespaces not permitted here): %v", err))
		}
		time.Sleep(10 * time.Millisecond)
	}
	skipUnlessRequired(t, "namespaced child never bound its namespace file")
	return nil, 0
}

// The detached namespace is found in both layouts seen on staging2 on 2026-12-29: the
// child's main thread in the VM's own namespace (the node where SAM tools were refused)
// and in the detached one (the nodes where they opened). The target can be listened in
// and dialed through, and the VM's namespace cannot reach the listener.
func TestNetworkNamespaceOpensTheDetachedNamespaceFile(t *testing.T) {
	for name, script := range map[string]string{
		"main thread in the VM's namespace":     `exec sleep 60`,
		"main thread in the detached namespace": `exec nsenter --net="$1" sleep 60`,
	} {
		t.Run(name, func(t *testing.T) {
			h, pid := startRootlessKitChild(t, script)
			got, err := h.NetworkNamespace()
			if err != nil {
				t.Fatalf("NetworkNamespace: %v", err)
			}
			defer got.Close()
			want, err := netns.Identify("/proc/" + strconv.Itoa(pid) + "/root" + namespaceFile(t, h))
			if err != nil {
				t.Fatal(err)
			}
			if got.ID != want.ID {
				t.Fatalf("got namespace %s, want the detached one %s", got.ID, want.ID)
			}
			if got.Path != "" {
				t.Fatalf("target names a path (%q); it must enter through its descriptor", got.Path)
			}

			listener, err := netns.Listen(got, "tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatalf("listen in the detached namespace: %v", err)
			}
			defer listener.Close()
			go func() {
				if c, err := listener.Accept(); err == nil {
					_ = c.Close()
				}
			}()
			conn, err := netns.DialContext(context.Background(), got, "tcp", listener.Addr().String())
			if err != nil {
				t.Fatalf("dial in the detached namespace: %v", err)
			}
			_ = conn.Close()
			if c, err := net.DialTimeout("tcp", listener.Addr().String(), time.Second); err == nil {
				_ = c.Close()
				t.Fatal("the VM's own namespace reached a listener in the detached namespace")
			}
		})
	}
}

func TestNetworkNamespaceRefusesAMissingNamespaceFile(t *testing.T) {
	h := startPlainChild(t)
	_, err := h.NetworkNamespace()
	if !errors.Is(err, ErrDetachedNamespaceMissing) {
		t.Fatalf("error = %v, want ErrDetachedNamespaceMissing", err)
	}
	if !strings.Contains(err.Error(), "detached network namespace file is missing") {
		t.Fatalf("error %q does not name the missing file", err)
	}
}

// The namespace file is in a directory the Docker user controls: a link put in its
// place is not followed, whatever it points at.
func TestNetworkNamespaceRefusesALinkInPlaceOfTheNamespaceFile(t *testing.T) {
	regular := filepath.Join(t.TempDir(), "regular")
	if err := os.WriteFile(regular, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	for name, dest := range map[string]string{
		"the agent's namespace": "/proc/self/ns/net",
		"the host's namespace":  "/proc/1/ns/net",
		"a regular file":        regular,
	} {
		t.Run(name, func(t *testing.T) {
			h := startPlainChild(t)
			if err := os.Symlink(dest, namespaceFile(t, h)); err != nil {
				t.Fatal(err)
			}
			_, err := h.NetworkNamespace()
			if !errors.Is(err, errNotDockerUserNamespace) || !strings.Contains(err.Error(), "link") {
				t.Fatalf("error = %v, want a refused link", err)
			}
		})
	}
}

func TestNetworkNamespaceRefusesASubstitutedFile(t *testing.T) {
	h := startPlainChild(t)
	if err := os.WriteFile(namespaceFile(t, h), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := h.NetworkNamespace()
	if !errors.Is(err, errNotDockerUserNamespace) || !strings.Contains(err.Error(), "not a namespace file") {
		t.Fatalf("error = %v, want a refused regular file", err)
	}
}

// A namespace bound in place of the file is refused when it is the agent's own (the
// VM's) or another kind of namespace, even though it is a real namespace file.
func TestNetworkNamespaceRefusesANamespaceBoundInPlace(t *testing.T) {
	for name, tc := range map[string]struct{ bind, want string }{
		"the agent's network namespace": {"/proc/self/ns/net", "the agent's own"},
		"a UTS namespace":               {"/proc/self/ns/uts", "not a network namespace"},
	} {
		t.Run(name, func(t *testing.T) {
			h := startChildWithBound(t, tc.bind)
			_, err := h.NetworkNamespace()
			if !errors.Is(err, errNotDockerUserNamespace) || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error = %v, want a refusal naming %q", err, tc.want)
			}
		})
	}
}

// startChildWithBound starts a child of this test's user in its own mount namespace,
// with bind mounted over the namespace file path there, as the Docker user can do in
// RootlessKit's child, and points the returned host's pid file at it. It needs root.
func startChildWithBound(t *testing.T, bind string) *Host {
	t.Helper()
	if os.Geteuid() != 0 {
		skipUnlessRequired(t, "binding over the namespace file needs a mount namespace; run as root")
	}
	h := &Host{uid: os.Getuid(), runDir: t.TempDir()}
	file := namespaceFile(t, h)
	if err := os.WriteFile(file, nil, 0o400); err != nil {
		t.Fatal(err)
	}
	ready := filepath.Join(t.TempDir(), "ready")
	// No --net: the child's own namespace is the VM's, as RootlessKit's child sees it.
	cmd := exec.Command("unshare", "--mount", "--propagation", "private", "sh", "-c",
		`set -e; mount --bind "$3" "$1"; : > "$2"; exec sleep 60`, "sh", file, ready, bind)
	if err := cmd.Start(); err != nil {
		skipUnlessRequired(t, fmt.Sprintf("cannot start a child with its own mount namespace: %v", err))
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	for i := 0; ; i++ {
		if _, err := os.Stat(ready); err == nil {
			break
		}
		if i == 300 {
			skipUnlessRequired(t, "child never bound the namespace file")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(file), "child_pid"), []byte(strconv.Itoa(cmd.Process.Pid)), 0o644); err != nil {
		t.Fatal(err)
	}
	return h
}

// checkNamespaceFile on descriptors any user can open: the agent's own network
// namespace, another kind of namespace, and a regular file are all refused.
func TestCheckNamespaceFileRefusesWhatIsNotTheDockerUsersNetwork(t *testing.T) {
	regular := filepath.Join(t.TempDir(), "regular")
	if err := os.WriteFile(regular, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]string{
		"/proc/self/ns/net": "the agent's own",
		"/proc/self/ns/uts": "not a network namespace",
		regular:             "not a namespace file",
	} {
		f, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		err = checkNamespaceFile(f, os.Getuid())
		_ = f.Close()
		if !errors.Is(err, errNotDockerUserNamespace) || !strings.Contains(err.Error(), want) {
			t.Fatalf("%s: error = %v, want a refusal naming %q", path, err, want)
		}
	}
}

// The owner check alone, on a namespace that is not the agent's own: a user namespace
// created by another uid is refused.
func TestNamespaceOwnedByAnotherUserIsRefused(t *testing.T) {
	// The bound file exists before the child reports ready; the child's own
	// /proc/<pid>/ns/net would not show the detached namespace until it had entered it.
	h, pid := startRootlessKitChild(t, `exec sleep 60`)
	open := func() *os.File {
		f, err := os.Open("/proc/" + strconv.Itoa(pid) + "/root" + namespaceFile(t, h))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = f.Close() })
		return f
	}
	if err := checkNamespaceFile(open(), os.Getuid()); err != nil {
		t.Fatalf("own user's namespace refused: %v", err)
	}
	if err := checkNamespaceFile(open(), os.Getuid()+1); !errors.Is(err, errNotDockerUserNamespace) {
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
