package machine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Test the actual argument builders for both execution paths: merely testing a
// copy helper missed the original bug when the native inode was still mounted.
func TestContainersNeverRelabelTheNativeExecutable(t *testing.T) {
	l := Layout{Root: "/opt/sam"}
	for _, enabled := range []bool{false, true} {
		c := containerLauncher{layout: l, selinux: enabled}
		for name, args := range map[string][]string{
			"workspace": c.slotArgs(testSpec(l)),
			"warm":      c.warmArgs("https://api.example.test"),
		} {
			found := false
			for _, mount := range values(args, "--volume") {
				parts := strings.Split(mount, ":")
				if enabled && parts[0] == l.Binary() {
					t.Errorf("%s mounts the native executable: %s", name, mount)
				}
				if len(parts) >= 3 && parts[1] == l.Binary() {
					want := filepath.Join(l.Root, "container-bin", "vm-agent")
					if name == "warm" {
						want = l.warmBinary()
					}
					if !enabled {
						want = l.Binary()
					}
					if parts[0] != want || parts[2] != map[bool]string{false: "ro", true: "ro,z"}[enabled] {
						t.Errorf("%s executable mount: %s", name, mount)
					}
					found = true
				}
			}
			if !found {
				t.Errorf("%s lacks separate read-only executable mount", name)
			}
		}
	}
}

func executableFixture(t *testing.T) (Layout, string) {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	l := Layout{Root: root}
	if err := l.create(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(l.Binary(), []byte("old executable"), 0o755); err != nil {
		t.Fatal(err)
	}
	return l, l.Binary()
}

func TestContainerExecutableIsACopyAndNeverTruncatesMountedInodes(t *testing.T) {
	l, source := executableFixture(t)
	if err := copyContainerExecutable(source, l.containerBinary()); err != nil {
		t.Fatal(err)
	}
	native, _ := os.Stat(source)
	old, err := os.Open(l.containerBinary())
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	mounted, _ := old.Stat()
	if os.SameFile(native, mounted) {
		t.Fatal("container shares native executable inode")
	}
	if err := replaceFile(source, []byte("new executable"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := copyContainerExecutable(source, l.containerBinary()); err != nil {
		t.Fatal(err)
	}
	fresh, _ := os.Stat(l.containerBinary())
	if os.SameFile(mounted, fresh) {
		t.Fatal("mounted inode was reused")
	}
	raw := make([]byte, len("old executable"))
	if _, err := old.ReadAt(raw, 0); err != nil || string(raw) != "old executable" {
		t.Fatalf("mounted executable changed: %q %v", raw, err)
	}
	if got, _ := os.ReadFile(l.containerBinary()); string(got) != "new executable" {
		t.Fatalf("new executable: %q", got)
	}
}

func TestContainerExecutableRefusesUnsafePaths(t *testing.T) {
	for _, kind := range []string{"source symlink", "source writable", "source group writable", "source directory", "target symlink", "parent symlink", "parent writable", "parent group writable"} {
		t.Run(kind, func(t *testing.T) {
			l, source := executableFixture(t)
			target := l.containerBinary()
			safe := filepath.Join(l.Root, "untouched")
			if err := os.WriteFile(safe, []byte("owner data"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(filepath.Dir(target), 0o755); err != nil {
				t.Fatal(err)
			}
			switch kind {
			case "source symlink":
				if err := os.Remove(source); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(safe, source); err != nil {
					t.Fatal(err)
				}
			case "source writable":
				if err := os.Chmod(source, 0o777); err != nil {
					t.Fatal(err)
				}
			case "source group writable":
				if err := os.Chmod(source, 0o775); err != nil {
					t.Fatal(err)
				}
			case "source directory":
				if err := os.Remove(source); err != nil {
					t.Fatal(err)
				}
				if err := os.Mkdir(source, 0o755); err != nil {
					t.Fatal(err)
				}
			case "target symlink":
				if err := os.Symlink(safe, target); err != nil {
					t.Fatal(err)
				}
			case "parent symlink":
				if err := os.Remove(filepath.Dir(target)); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(filepath.Dir(source), filepath.Dir(target)); err != nil {
					t.Fatal(err)
				}
			case "parent writable":
				if err := os.Chmod(filepath.Dir(target), 0o777); err != nil {
					t.Fatal(err)
				}
			case "parent group writable":
				if err := os.Chmod(filepath.Dir(target), 0o775); err != nil {
					t.Fatal(err)
				}
			}
			err := copyContainerExecutable(source, target)
			if err == nil {
				t.Fatal("unsafe executable accepted")
			}
			if strings.Contains(kind, "writable") {
				path := source
				if strings.HasPrefix(kind, "parent") {
					path = filepath.Dir(target)
				}
				if !strings.Contains(err.Error(), fmt.Sprintf("SAM executable path %q is writable", path)) || !strings.Contains(err.Error(), "machine owner must remove group and world write access") {
					t.Fatalf("refusal does not identify the path and owner's recovery action: %v", err)
				}
			}
			if raw, _ := os.ReadFile(safe); string(raw) != "owner data" {
				t.Fatal("owner data changed")
			}
		})
	}
}

// Labels follow inodes, not pathnames. The fake deliberately models that, so a
// rename/hardlink cannot make the poisoned rollback test pass accidentally.
func fakeNativePolicy(t *testing.T) (nativeLabelOperations, func(string) string) {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("SELinux context parsing is Linux-specific")
	}
	const expected = "system_u:object_r:local_executable_t:s0"
	labels := make(map[uint64]string)
	key := func(path string) uint64 {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		return info.Sys().(*syscall.Stat_t).Ino
	}
	read := func(path string) (string, error) {
		if label, ok := labels[key(path)]; ok {
			return label, nil
		}
		return "system_u:object_r:container_file_t:s0", nil
	}
	return nativeLabelOperations{
		policy: func(context.Context, string) (string, error) { return expected, nil },
		read:   read,
		set:    func(path, label string) error { labels[key(path)] = label; return nil },
	}, func(path string) string { label, _ := read(path); return label }
}

func TestNativeLabelRepairLeavesOldMountedInodeAlone(t *testing.T) {
	_, source := executableFixture(t)
	old, err := os.Open(source)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	before, _ := old.Stat()
	ops, label := fakeNativePolicy(t)
	if err := applyNativeExecutableLabel(context.Background(), source, source, ops); err != nil {
		t.Fatal(err)
	}
	after, _ := os.Stat(source)
	if os.SameFile(before, after) {
		t.Fatal("relabeling changed the inode still mounted by an old container")
	}
	if label(source) != "system_u:object_r:local_executable_t:s0" {
		t.Fatal("local final-path policy was ignored")
	}
	if raw, _ := os.ReadFile(source); string(raw) != "old executable" {
		t.Fatal("repair changed executable bytes")
	}
}

func TestNativeLabelRepairRefusesEveryPolicyFailureBeforePublication(t *testing.T) {
	for _, kind := range []string{"lookup", "invalid policy", "read", "set", "verification"} {
		t.Run(kind, func(t *testing.T) {
			_, source := executableFixture(t)
			before, _ := os.Stat(source)
			ops, _ := fakeNativePolicy(t)
			failure := errors.New("policy operation failed")
			switch kind {
			case "lookup":
				ops.policy = func(context.Context, string) (string, error) { return "", failure }
			case "invalid policy":
				ops.policy = func(context.Context, string) (string, error) { return "<<none>>", nil }
			case "read":
				ops.read = func(string) (string, error) { return "", failure }
			case "set":
				ops.set = func(string, string) error { return failure }
			case "verification":
				ops.set = func(string, string) error { return nil }
			}
			if err := applyNativeExecutableLabel(context.Background(), source, source, ops); err == nil {
				t.Fatal("policy failure accepted")
			}
			after, _ := os.Stat(source)
			if !os.SameFile(before, after) {
				t.Fatal("failed repair replaced installed executable")
			}
		})
	}
}

func TestUpgradeAndPoisonedRollbackUseFinalNativePolicy(t *testing.T) {
	l, _ := executableFixture(t)
	ops, label := fakeNativePolicy(t)
	saved := nativeExecutableLabel
	nativeExecutableLabel = func(ctx context.Context, path, final string) error {
		if final != l.Binary() {
			t.Fatalf("policy queried for staging path: %s", final)
		}
		return applyNativeExecutableLabel(ctx, path, final, ops)
	}
	t.Cleanup(func() { nativeExecutableLabel = saved })
	next := l.Binary() + ".next"
	if err := os.WriteFile(next, []byte("new executable"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := l.replaceBinary(next, "new"); err != nil {
		t.Fatal(err)
	}
	if label(l.Binary()) != "system_u:object_r:local_executable_t:s0" || label(l.previousBinary()) != "system_u:object_r:local_executable_t:s0" {
		t.Fatal("upgrade left an unusable executable")
	}
	// An older release can leave a separate poisoned previous inode on disk.
	if err := replaceFile(l.previousBinary(), []byte("old executable"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := l.undoUpdate("test rollback"); !errors.Is(err, errUpdated) {
		t.Fatal(err)
	}
	if label(l.Binary()) != "system_u:object_r:local_executable_t:s0" {
		t.Fatal("rollback restored poisoned executable")
	}
	if raw, _ := os.ReadFile(l.Binary()); string(raw) != "old executable" {
		t.Fatal("rollback restored wrong version")
	}
}

func TestNativePolicyRequestsRawFinalPathContext(t *testing.T) {
	final := "/opt/sam/bin/vm-agent"
	_, err := nativePolicyContext(t.Context(), final, func(_ context.Context, tool string, args ...string) (string, error) {
		if tool != "/usr/sbin/matchpathcon" || !slices.Equal(args, []string{"-N", "-n", "-m", "file", "--", final}) {
			t.Fatalf("policy lookup can translate or ignore final context: %s %v", tool, args)
		}
		return "system_u:object_r:local_executable_t:s0", nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestCorrectNativeLabelKeepsInstalledInode(t *testing.T) {
	_, source := executableFixture(t)
	ops, _ := fakeNativePolicy(t)
	expected, _ := ops.policy(t.Context(), source)
	if err := ops.set(source, expected); err != nil {
		t.Fatal(err)
	}
	before, _ := os.Stat(source)
	ops.set = func(string, string) error { t.Fatal("correct label was changed"); return nil }
	if err := applyNativeExecutableLabel(t.Context(), source, source, ops); err != nil {
		t.Fatal(err)
	}
	after, _ := os.Stat(source)
	if !os.SameFile(before, after) {
		t.Fatal("correct native inode was needlessly replaced")
	}
}

func TestContainerExecutableRefusesUnexpectedOwner(t *testing.T) {
	l, source := executableFixture(t)
	if os.Geteuid() == 0 {
		if err := os.Chown(source, 65534, 65534); err != nil {
			t.Fatal(err)
		}
	} else {
		// A root-owned real file provides the wrong-owner control without sudo.
		source = "/etc/passwd"
		info, err := os.Lstat(source)
		if err != nil || info.Sys().(*syscall.Stat_t).Uid != 0 {
			t.Skip("no root-owned control file")
		}
	}
	if err := copyContainerExecutable(source, l.containerBinary()); err == nil {
		t.Fatal("unexpected owner accepted")
	}
	if _, err := os.Lstat(l.containerBinary()); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("unsafe executable published")
	}
}

func TestCopyPathIsLockedUntilDockerHasConsumedIt(t *testing.T) {
	l, source := executableFixture(t)
	entered, release, finished := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	go func() {
		finished <- l.withContainerBinary(t.Context(), source, func() error {
			close(entered)
			<-release // Docker is between relabeling and mounting the path.
			return nil
		})
	}()
	select {
	case <-entered:
	case err := <-finished:
		t.Fatalf("copy did not reach Docker consumption: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("copy did not reach Docker consumption")
	}
	if hardening.TryLock() {
		hardening.Unlock()
		close(release)
		<-finished
		t.Fatal("another launch or update can replace the source while Docker consumes it")
	}
	second := make(chan error, 1)
	go func() { second <- l.withContainerBinary(t.Context(), source, func() error { return nil }) }()
	close(release)
	if err := <-finished; err != nil {
		t.Fatal(err)
	}
	if err := <-second; err != nil {
		t.Fatal(err)
	}
}

func TestSlowWarmDoesNotBlockChatsOrNativeReplacement(t *testing.T) {
	l, source := executableFixture(t)
	entered, release, warmDone := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	go func() {
		warmDone <- l.withWarmBinary(t.Context(), func() error { close(entered); <-release; return nil })
	}()
	select {
	case <-entered:
	case err := <-warmDone:
		t.Fatalf("warm copy failed: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("warm did not reach installer")
	}
	defer func() {
		close(release)
		if err := <-warmDone; err != nil {
			t.Error(err)
		}
	}()
	if warmingExecutable.TryLock() {
		warmingExecutable.Unlock()
		t.Fatal("another warm can replace the source while the installer consumes it")
	}
	if !hardening.TryLock() {
		t.Fatal("slow warm blocks chats and native rollback")
	}
	hardening.Unlock()
	warmInode, _ := os.Stat(l.warmBinary())
	chatDone := make(chan error, 1)
	go func() { chatDone <- l.withContainerBinary(t.Context(), source, func() error { return nil }) }()
	select {
	case err := <-chatDone:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("ordinary launch waited for warm completion")
	}
	next := l.Binary() + ".next"
	if err := os.WriteFile(next, []byte("new native executable"), 0o755); err != nil {
		t.Fatal(err)
	}
	updateDone := make(chan error, 1)
	go func() { updateDone <- l.replaceBinary(next, "next") }()
	select {
	case err := <-updateDone:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("native replacement waited for warm completion")
	}
	after, _ := os.Stat(l.warmBinary())
	if !os.SameFile(warmInode, after) {
		t.Fatal("warm source changed while Docker consumed it")
	}
	if raw, _ := os.ReadFile(l.warmBinary()); string(raw) != "old executable" {
		t.Fatal("warm copy bytes changed")
	}
}
