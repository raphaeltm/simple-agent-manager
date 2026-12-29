// Package statefiles keeps the VM agent's own files on the machine readable by root only.
//
// The agent's databases hold session state and chat messages. SQLite creates a database, and
// later its -wal and -shm side files, with the mode of the database file, or 0644 under the usual
// umask when it creates the database itself. Side files come and go while the agent runs, so a
// chmod after opening is not enough: the database file must be 0600 before SQLite first opens it.
// The folder that holds them loses its read bits too, so nothing in it can be listed.
package statefiles

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// sqliteSideFiles are the files SQLite keeps beside a database.
var sqliteSideFiles = []string{"-wal", "-shm", "-journal"}

// PrepareSQLite makes sure the database at path exists and is readable by its owner only, with
// any side files left by an earlier run, before SQLite opens it. A database SQLite then creates
// side files for gives them the same mode. An existing database is never opened here: closing a
// descriptor would drop this process's SQLite locks on it. Links are never followed (ownerOnly
// changes regular files only), and an in-memory or empty path is left alone.
func PrepareSQLite(path string) error {
	if path == "" || path == ":memory:" || strings.HasPrefix(path, "file:") {
		return nil
	}
	_, err := os.Lstat(path)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		f, createErr := os.OpenFile(path, os.O_RDONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o600)
		if createErr != nil && !errors.Is(createErr, fs.ErrExist) {
			return fmt.Errorf("prepare database %s: %w", path, createErr)
		}
		if f != nil {
			if err := f.Close(); err != nil {
				return fmt.Errorf("prepare database %s: %w", path, err)
			}
		}
	case err != nil:
		return fmt.Errorf("prepare database %s: %w", path, err)
	}
	paths := []string{path}
	for _, suffix := range sqliteSideFiles {
		paths = append(paths, path+suffix)
	}
	var errs []error
	for _, p := range paths {
		if err := ownerOnly(p); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// Secure tightens what an earlier run of the agent, or an older agent, left in its state folder
// dir: the folder keeps only its search bits for others (so a folder another account must pass
// through, such as the devcontainer image cache, stays reachable), every file directly in it
// becomes owner-only, and every folder in private is made owner-only with all it holds. It never
// loosens a mode, follows no links, and reports what it could not change without stopping.
func Secure(dir string, private ...string) error {
	if dir == "" {
		return nil
	}
	info, err := os.Lstat(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("secure %s: %w", dir, err)
	}
	if !info.IsDir() {
		return fmt.Errorf("secure %s: not a folder", dir)
	}
	if err := refuseShared(dir, info); err != nil {
		return err
	}
	var errs []error
	if err := removeBits(dir, info.Mode(), 0o066); err != nil {
		errs = append(errs, err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return errors.Join(append(errs, fmt.Errorf("secure %s: %w", dir, err))...)
	}
	for _, entry := range entries {
		if entry.Type().IsRegular() {
			if err := ownerOnly(filepath.Join(dir, entry.Name())); err != nil {
				errs = append(errs, err)
			}
		}
	}
	for _, folder := range private {
		if err := securePrivateTree(folder); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// Modes lists the mode of dir and of each file directly in it, for logs; it reads no contents.
func Modes(dir string) string {
	info, err := os.Lstat(dir)
	if err != nil {
		return ""
	}
	parts := []string{fmt.Sprintf("%s=%04o", filepath.Base(dir)+"/", info.Mode().Perm())}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return strings.Join(parts, " ")
	}
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil {
			continue
		}
		name := entry.Name()
		if entry.IsDir() {
			name += "/"
		}
		parts = append(parts, fmt.Sprintf("%s=%04o", name, info.Mode().Perm()))
	}
	return strings.Join(parts, " ")
}

// refuseShared refuses a folder that holds other accounts' files, such as /tmp or /: it is not
// the agent's to change.
func refuseShared(dir string, info fs.FileInfo) error {
	if info.Mode()&os.ModeSticky != 0 || filepath.Dir(filepath.Clean(dir)) == filepath.Clean(dir) {
		return fmt.Errorf("secure %s: a shared folder, not the agent's own; move the agent's state out of it", dir)
	}
	return nil
}

func securePrivateTree(root string) error {
	if root == "" {
		return nil
	}
	info, err := os.Lstat(root)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("secure %s: %w", root, err)
	}
	if !info.IsDir() {
		return fmt.Errorf("secure %s: not a folder", root)
	}
	if err := refuseShared(root, info); err != nil {
		return err
	}
	var errs []error
	walkErr := filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			errs = append(errs, walkErr)
			return nil
		}
		if !d.IsDir() && !d.Type().IsRegular() {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				errs = append(errs, err)
			}
			return nil
		}
		if err := removeBits(p, info.Mode(), 0o077); err != nil {
			errs = append(errs, err)
		}
		return nil
	})
	return errors.Join(append(errs, walkErr)...)
}

// ownerOnly removes every group and other bit from the regular file at path, if it exists.
func ownerOnly(path string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("secure %s: %w", path, err)
	}
	if !info.Mode().IsRegular() {
		return nil
	}
	return removeBits(path, info.Mode(), 0o077)
}

func removeBits(path string, mode fs.FileMode, bits fs.FileMode) error {
	perm := mode.Perm()
	if perm&bits == 0 {
		return nil
	}
	if err := os.Chmod(path, perm&^bits); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("secure %s: %w", path, err)
	}
	return nil
}
