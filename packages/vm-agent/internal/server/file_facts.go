package server

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// listDirectory returns a line for everything in a directory: type, size,
// change time and name, separated by tabs. A container also gives a line for the directory itself.
func (s *Server) listDirectory(ctx context.Context, containerID, user, workDir, path string) (string, error) {
	if s.isStandaloneWorkspaceExec() && runtime.GOOS == "darwin" {
		return localDirectoryList(ctx, fromWorkDir(workDir, path))
	}
	output, _, err := s.execInContainer(ctx, containerID, user, workDir,
		"find", findStartingPoint(path), "-maxdepth", "1", "-not", "-name", ".", "-printf", `%y\t%s\t%T@\t%f\n`)
	return output, err
}

// findStartingPoint makes find read path as a path. find takes everything from the first
// argument that starts with "-", or is exactly "!" or "(", as its expression, and has no "--"
// for starting points, so such a relative path gets a "./" prefix, which names the same file.
// Absolute paths start with "/".
func findStartingPoint(path string) string {
	if strings.HasPrefix(path, "-") || path == "!" || path == "(" {
		return "./" + path
	}
	return path
}

// statFile returns a file's type, size and change time, separated by tabs.
func (s *Server) statFile(ctx context.Context, containerID, user, workDir, path string) (stdout, stderr string, err error) {
	if s.isStandaloneWorkspaceExec() && runtime.GOOS == "darwin" {
		stdout, err = localFileFacts(fromWorkDir(workDir, path))
		return stdout, "", err
	}
	return s.execInContainer(ctx, containerID, user, workDir, "stat", "-c", "%F\t%s\t%Y", "--", path)
}

// The find and stat of a Mac cannot print these. The agent of a standalone workspace runs as the
// workspace's own user, so it sees exactly what they would.

func fromWorkDir(workDir, path string) string {
	if filepath.IsAbs(path) {
		return path
	}
	return filepath.Join(workDir, path)
}

func localDirectoryList(ctx context.Context, dir string) (string, error) {
	folder, err := os.Open(dir)
	if err != nil {
		return "", err
	}
	defer folder.Close()
	var out strings.Builder
	for ctx.Err() == nil { // a folder can be so large that the caller gives up
		entries, err := folder.ReadDir(256)
		if errors.Is(err, io.EOF) {
			return out.String(), nil
		}
		if err != nil {
			return "", err
		}
		for _, entry := range entries {
			info, err := entry.Info()
			if err != nil {
				continue // deleted since
			}
			at := info.ModTime()
			fmt.Fprintf(&out, "%s\t%d\t%d.%09d\t%s\n", snapshotFindTypeForMode(info.Mode()), info.Size(), at.Unix(), at.Nanosecond(), entry.Name())
		}
	}
	return "", ctx.Err()
}

func localFileFacts(path string) (string, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	kind := "regular file"
	switch {
	case info.IsDir():
		kind = "directory"
	case info.Mode()&os.ModeSymlink != 0:
		kind = "symbolic link"
	case !info.Mode().IsRegular():
		kind = "special file"
	}
	return fmt.Sprintf("%s\t%d\t%d\n", kind, info.Size(), info.ModTime().Unix()), nil
}
