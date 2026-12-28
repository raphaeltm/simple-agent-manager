//go:build linux

package rootlessdocker

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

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

func TestNetworkNamespaceOfTheDockerUsersChild(t *testing.T) {
	h := hostWithChild(t, os.Getuid(), strconv.Itoa(os.Getpid()))
	got, err := h.NetworkNamespace()
	if err != nil {
		t.Fatalf("NetworkNamespace: %v", err)
	}
	want, err := netns.Identify("/proc/" + strconv.Itoa(os.Getpid()) + "/ns/net")
	if err != nil {
		t.Fatal(err)
	}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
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
