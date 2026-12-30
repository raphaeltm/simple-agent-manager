package machine

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"syscall"

	"github.com/opencontainers/selinux/go-selinux"
)

func (l Layout) containerBinary() string {
	return filepath.Join(l.Root, "container-bin", "vm-agent")
}

func (l Layout) warmBinary() string { return filepath.Join(l.Root, "container-bin", "vm-agent-warm") }

// Only warming waits for another installer. It must not hold up native rollback
// or ordinary chat starts while npm or an agent download is slow.
var warmingExecutable sync.Mutex

func (l Layout) restoreNativeExecutable(ctx context.Context) error {
	// beginTrial may already have scheduled rollback. A slow startup repair
	// must not publish the failed version after rollback has restored its prior.
	hardening.Lock()
	defer hardening.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	return nativeExecutableLabel(ctx, l.Binary(), l.Binary())
}

// checkExecutablePath refuses links and paths writable by somebody other than
// this service (root on an installed machine). Root-owned sticky ancestors such
// as /tmp cannot let another user replace a directory owned by this service.
func checkExecutablePath(path string, missing bool) error {
	return checkExecutablePathKind(path, missing, false)
}

func checkExecutablePathKind(path string, missing, directory bool) error {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return errors.New("SAM executable path is not absolute and clean")
	}
	for at := path; ; at = filepath.Dir(at) {
		info, err := os.Lstat(at)
		if errors.Is(err, os.ErrNotExist) && at == path && missing {
			continue
		}
		if err != nil {
			return err
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || (stat.Uid != uint32(os.Geteuid()) && (at == path || stat.Uid != 0)) {
			return fmt.Errorf("SAM executable path %q has an unexpected owner. The machine owner must install SAM with files owned by its service account and parent directories owned by that account or root", at)
		}
		wantDirectory := at != path || directory
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("SAM executable path %q is a symbolic link. The machine owner must install SAM through real directories", at)
		}
		if (wantDirectory && !info.IsDir()) || (!wantDirectory && !info.Mode().IsRegular()) {
			return fmt.Errorf("SAM executable path %q is not a regular file in real directories", at)
		}
		stickyRoot := wantDirectory && stat.Uid == 0 && info.Mode()&os.ModeSticky != 0
		if info.Mode().Perm()&0o022 != 0 && !stickyRoot {
			return fmt.Errorf("SAM executable path %q is writable by other users. The machine owner must remove group and world write access from this path", at)
		}
		if at == filepath.Dir(at) {
			return nil
		}
	}
}

// withContainerBinary is serialized with native replacement and rollback.
// Docker may relabel this real COPY, never the inode used by systemd. Atomic
// replacement leaves existing containers attached to their complete old inode.
func (l Layout) withContainerBinary(ctx context.Context, source string, consume func() error) error {
	hardening.Lock()
	defer hardening.Unlock()
	if err := l.prepareExecutableCopy(ctx, source, l.containerBinary()); err != nil {
		return err
	}
	// Docker resolves the source for relabeling and binding in separate steps.
	// Do not let another launch replace the pathname between those steps. The
	// detached ordinary run is bounded by containerStartTimeout.
	return consume()
}

func (l Layout) withWarmBinary(ctx context.Context, consume func() error) error {
	warmingExecutable.Lock()
	defer warmingExecutable.Unlock()
	err := func() error {
		hardening.Lock()
		defer hardening.Unlock()
		return l.prepareExecutableCopy(ctx, l.Binary(), l.warmBinary())
	}()
	if err != nil {
		return err
	}
	// A distinct source and its own lock keep the bind stable without keeping
	// the native/ordinary lock during the foreground installer (warmTimeout).
	return consume()
}

// Caller holds hardening; a warm caller also holds warmingExecutable. No path
// ever takes these locks in the opposite order.
func (l Layout) prepareExecutableCopy(ctx context.Context, source, target string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if source != l.Binary() {
		return errors.New("workspace executable is not SAM's installed program")
	}
	if err := nativeExecutableLabel(ctx, source, l.Binary()); err != nil {
		return err
	}
	return copyContainerExecutable(source, target)
}

func copyContainerExecutable(source, target string) error {
	// The containing SAM directory must already be trusted before creating a child.
	parent := filepath.Dir(target)
	if err := checkExecutableDirectory(filepath.Dir(parent)); err != nil {
		return err
	}
	if err := os.Mkdir(parent, 0o755); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	if err := checkExecutableDirectory(parent); err != nil {
		return err
	}
	return copyExecutable(source, target, nil)
}

func copyExecutable(source, target string, beforePublish func(string) error) error {
	if err := checkExecutablePath(source, false); err != nil {
		return err
	}
	in, err := os.OpenFile(source, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer in.Close()
	info, err := in.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return errors.New("SAM executable changed before it was opened")
	}
	parent := filepath.Dir(target)
	if err := checkExecutablePath(target, true); err != nil {
		return err
	}
	out, err := os.CreateTemp(parent, ".vm-agent-*")
	if err != nil {
		return err
	}
	defer os.Remove(out.Name())
	_, copyErr := io.Copy(out, in) // Copies bytes only, never labels or other xattrs.
	if err := errors.Join(copyErr, out.Chmod(0o755), out.Sync(), out.Close()); err != nil {
		return err
	}
	if beforePublish != nil {
		if err := beforePublish(out.Name()); err != nil {
			return err
		}
		if err := syncFile(out.Name()); err != nil {
			return err
		}
	}
	if err := os.Rename(out.Name(), target); err != nil {
		return err
	}
	dir, err := os.Open(parent)
	if err != nil {
		return err
	}
	return errors.Join(dir.Sync(), dir.Close())
}

func checkExecutableDirectory(path string) error {
	return checkExecutablePathKind(path, false, true)
}

type nativeLabelOperations struct {
	policy func(context.Context, string) (string, error)
	read   func(string) (string, error)
	set    func(string, string) error
}

// The policy is queried for the FINAL pathname, including when a staged update
// or an old hardlinked rollback inode currently has a different pathname.
var nativeExecutableLabel = defaultNativeExecutableLabel

func defaultNativeExecutableLabel(ctx context.Context, path, final string) error {
	if !selinux.GetEnabled() {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, containerQueryTimeout)
	defer cancel()
	return applyNativeExecutableLabel(ctx, path, final, nativeLabelOperations{
		policy: func(ctx context.Context, final string) (string, error) {
			return nativePolicyContext(ctx, final, output)
		},
		read: selinux.LfileLabel, set: selinux.LsetFileLabel,
	})
}

func nativePolicyContext(ctx context.Context, final string, run func(context.Context, string, ...string) (string, error)) (string, error) {
	// The xattr APIs use raw kernel contexts, not mcstrans display translations.
	return run(ctx, "/usr/sbin/matchpathcon", "-N", "-n", "-m", "file", "--", final)
}

func applyNativeExecutableLabel(ctx context.Context, path, final string, ops nativeLabelOperations) error {
	if err := checkExecutablePath(path, false); err != nil {
		return err
	}
	if err := checkExecutablePath(final, true); err != nil {
		return err
	}
	expected, err := ops.policy(ctx, final)
	if err != nil {
		return fmt.Errorf("read native SAM executable policy: %w", err)
	}
	parsed, err := selinux.NewContext(expected)
	if err != nil || parsed["user"] == "" || parsed["role"] == "" || parsed["type"] == "" || parsed["level"] == "" {
		return errors.New("native SAM executable policy returned no valid context")
	}
	current, err := ops.read(path)
	if err != nil {
		return err
	}
	if current != expected {
		// Old releases mounted this inode directly. Relabeling it in place would
		// revoke execution inside those still-running containers. Publish a real
		// copy instead; this also separates a poisoned hardlinked rollback inode.
		if err := copyExecutable(path, path, func(staged string) error {
			if err := ops.set(staged, expected); err != nil {
				return fmt.Errorf("restore native SAM executable label: %w", err)
			}
			got, err := ops.read(staged)
			if err != nil {
				return err
			}
			if got != expected {
				return errors.New("native SAM executable label did not match its policy after repair")
			}
			return nil
		}); err != nil {
			return err
		}
	}
	return nil
}
