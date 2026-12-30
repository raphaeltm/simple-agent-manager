package transferscratch

import (
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// Bind mounts (syscall.Mount, MS_BIND) exist only on Linux, where the VM agent's transfer scratch
// sweep runs against mounted archives.

func TestMountedArchiveProtected(t *testing.T) {
	c := testConfig(t)
	c.DryRun = false
	path := abandoned(t, c)
	outside := filepath.Join(t.TempDir(), "outside.tar")
	if err := os.WriteFile(outside, []byte("user data"), 0600); err != nil {
		t.Fatal(err)
	}
	mount := filepath.Join(path, "api.tar")
	if err := syscall.Mount(outside, mount, "", syscall.MS_BIND, ""); err != nil {
		t.Skipf("bind mounts unavailable: %v", err)
	}
	defer syscall.Unmount(mount, 0)
	r, err := Sweep(context.Background(), c, time.Now().Add(48*time.Hour))
	if err != nil || r.Protected != 1 || r.Removed != 0 {
		t.Fatalf("mounted archive %+v %v", r, err)
	}
	if bytes, err := os.ReadFile(outside); err != nil || string(bytes) != "user data" {
		t.Fatalf("mounted source changed %q %v", bytes, err)
	}
}
