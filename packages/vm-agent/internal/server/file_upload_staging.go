package server

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

type fileUploadError struct {
	status  int
	message string
	cause   error
}

func (e *fileUploadError) Error() string { return e.message }
func (e *fileUploadError) Unwrap() error { return e.cause }

// Spool to disk with io.Copy's bounded buffer. Validate before any workspace mutation.
// This also works with the unchanged multipart protocol used by older API workers.
func stageFileUpload(part *multipart.Part, fileMax, batchRemaining int64) (*os.File, int64, *fileUploadError) {
	file, err := os.CreateTemp("", "sam-file-upload-")
	if err != nil {
		return nil, 0, &fileUploadError{http.StatusInternalServerError, "failed to stage upload", err}
	}
	// Supported runtimes are Unix: keep only the fd, so a process death cannot orphan a spool.
	if err := os.Remove(file.Name()); err != nil {
		_ = file.Close()
		return nil, 0, &fileUploadError{http.StatusInternalServerError, "failed to unlink staged upload", err}
	}
	keep := false
	defer func() {
		if !keep {
			_ = file.Close()
			_ = os.Remove(file.Name())
		}
	}()
	limit := min(fileMax, batchRemaining)
	size, err := io.Copy(file, io.LimitReader(part, limit+1))
	if err != nil {
		return nil, 0, &fileUploadError{http.StatusRequestTimeout, "uploaded file body was interrupted", err}
	}
	if size > fileMax {
		return nil, 0, &fileUploadError{http.StatusRequestEntityTooLarge, "file exceeds maximum upload size", nil}
	}
	if size > batchRemaining {
		return nil, 0, &fileUploadError{http.StatusRequestEntityTooLarge, "total upload exceeds maximum batch size", nil}
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return nil, 0, &fileUploadError{http.StatusInternalServerError, "failed to read staged upload", err}
	}
	keep = true
	return file, size, nil
}

// A retry replaces one deterministic final filename atomically. An interrupted tee only
// owns its unpublished temporary file, and never truncates an earlier complete upload.
func (s *Server) storeUploadedPart(ctx context.Context, workspaceID, containerID, user, workDir, destination string, part *multipart.Part, batchRemaining int64) (int64, *fileUploadError) {
	file, size, failure := stageFileUpload(part, s.config.FileUploadMaxBytes, batchRemaining)
	if failure != nil {
		return 0, failure
	}
	defer func() { _ = file.Close(); _ = os.Remove(file.Name()) }()
	// Serialize publication with other uploads and workspace teardown. Reuse one path per
	// destination: after a process death, retry overwrites the abandoned temporary file.
	lock := s.workspaceLifecycleLock(workspaceID)
	if err := lock.Lock(ctx); err != nil {
		return 0, &fileUploadError{http.StatusRequestTimeout, "upload publication deadline exceeded", err}
	}
	defer lock.Unlock()
	if err := s.requireNoWorkspaceDeletion(workspaceID); err != nil {
		return 0, &fileUploadError{http.StatusConflict, "workspace deletion is in progress", err}
	}
	if err := s.requireWorkspaceNotEvicting(workspaceID); err != nil {
		return 0, &fileUploadError{http.StatusConflict, "workspace eviction is in progress", err}
	}
	currentContainer, currentDir, currentUser, err := s.resolveContainerForWorkspaceContext(ctx, workspaceID)
	if err != nil || currentContainer != containerID || currentDir != workDir || currentUser != user {
		return 0, &fileUploadError{http.StatusConflict, "workspace upload target changed", err}
	}
	if !filepath.IsAbs(destination) {
		destination = filepath.Join(workDir, destination)
	}
	destination = filepath.Clean(destination)
	dir := filepath.Dir(destination)
	mkdir, err := s.workspaceExecCommand(ctx, containerID, user, workDir, "mkdir", "-p", "--", dir)
	if err != nil {
		return 0, &fileUploadError{http.StatusInternalServerError, "failed to create upload directory command", err}
	}
	if err := mkdir.Run(); err != nil {
		return 0, &fileUploadError{http.StatusInternalServerError, "failed to create upload directory", err}
	}
	temporary := filepath.Join(dir, fmt.Sprintf(".sam-upload-%x", sha256.Sum256([]byte(destination))))
	// Unlink before opening: an old exec may retain its fd after an agent crash. It must
	// never share the new upload's inode, and tee must not follow a leftover symlink.
	remove, err := s.workspaceExecCommand(ctx, containerID, user, workDir, "rm", "-f", "--", temporary)
	if err != nil {
		return 0, &fileUploadError{http.StatusInternalServerError, "failed to prepare upload staging", err}
	}
	if err := remove.Run(); err != nil {
		return 0, &fileUploadError{http.StatusInternalServerError, "failed to clear interrupted upload", err}
	}
	committed := false
	defer func() {
		if committed {
			return
		}
		// A failed request's context cannot clean up its partial file. Give only this
		// cleanup the existing bounded upload budget; it cannot start an agent or a job.
		cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.config.FileUploadTimeout)
		defer cancel()
		cleanup, err := s.workspaceExecCommand(cleanupCtx, containerID, user, workDir, "rm", "-f", "--", temporary)
		if err == nil {
			err = cleanup.Run()
		}
		if err != nil {
			slog.Warn("Failed to remove interrupted workspace upload", "path", temporary, "error", err)
		}
	}()
	defaultMode, err := s.prepareUploadTemporary(ctx, containerID, user, workDir, temporary)
	if err != nil {
		return 0, &fileUploadError{http.StatusInternalServerError, "failed to protect upload staging", err}
	}
	write, err := s.workspaceExecCommand(ctx, containerID, user, workDir, "tee", "--", temporary)
	if err != nil {
		return 0, &fileUploadError{http.StatusInternalServerError, "failed to create upload write command", err}
	}
	write.Stdin, write.Stdout = file, io.Discard
	if err := write.Run(); err != nil {
		return 0, &fileUploadError{http.StatusInternalServerError, "failed to write uploaded file", err}
	}
	if err := s.preserveUploadPermissions(ctx, containerID, user, workDir, destination, temporary, defaultMode); err != nil {
		return 0, &fileUploadError{http.StatusInternalServerError, "failed to preserve uploaded file permissions", err}
	}
	if err := ctx.Err(); err != nil {
		return 0, &fileUploadError{http.StatusRequestTimeout, "upload deadline exceeded", err}
	}
	if s.isStandaloneWorkspaceExec() {
		localPath := func(path string) string {
			if filepath.IsAbs(path) {
				return path
			}
			return filepath.Join(workDir, path)
		}
		err = os.Rename(localPath(temporary), localPath(destination))
	} else {
		// The workspace container is Linux. -T refuses a directory destination instead of
		// silently creating a duplicate file inside it; both paths are operands after --.
		move, commandErr := s.workspaceExecCommand(ctx, containerID, user, workDir, "mv", "-fT", "--", temporary, destination)
		err = commandErr
		if commandErr == nil {
			err = move.Run()
		}
	}
	if err != nil {
		return 0, &fileUploadError{http.StatusInternalServerError, "failed to commit uploaded file", fmt.Errorf("atomic replace: %w", err)}
	}
	committed = true
	return size, nil
}

// Replacement keeps ordinary permission bits, like the previous in-place write. New files
// retain the process umask; special set-id bits are not carried onto new content.
func (s *Server) prepareUploadTemporary(ctx context.Context, containerID, user, workDir, temporary string) (os.FileMode, error) {
	if s.isStandaloneWorkspaceExec() {
		file, err := os.OpenFile(temporary, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0666)
		if err != nil {
			return 0, err
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil {
			return 0, err
		}
		return info.Mode().Perm(), file.Chmod(0600)
	}
	// Capture the container's default mode on an EMPTY file, then protect it before tee gets data.
	empty, err := s.workspaceExecCommand(ctx, containerID, user, workDir, "tee", "--", temporary)
	if err != nil {
		return 0, err
	}
	empty.Stdout = io.Discard
	if err := empty.Run(); err != nil {
		return 0, err
	}
	mode, err := s.uploadFileMode(ctx, containerID, user, workDir, temporary)
	if err != nil {
		return 0, err
	}
	return mode, s.chmodUpload(ctx, containerID, user, workDir, temporary, 0600)
}

func (s *Server) uploadFileMode(ctx context.Context, containerID, user, workDir, path string) (os.FileMode, error) {
	stat, err := s.workspaceExecCommand(ctx, containerID, user, workDir, "stat", "-L", "-c", "%a", "--", path)
	if err != nil {
		return 0, err
	}
	output, err := stat.Output()
	if err != nil {
		return 0, err
	}
	mode, err := strconv.ParseUint(strings.TrimSpace(string(output)), 8, 32)
	return os.FileMode(mode & 0777), err
}

func (s *Server) chmodUpload(ctx context.Context, containerID, user, workDir, path string, mode os.FileMode) error {
	if s.isStandaloneWorkspaceExec() {
		return os.Chmod(path, mode.Perm())
	}
	chmod, err := s.workspaceExecCommand(ctx, containerID, user, workDir, "chmod", strconv.FormatUint(uint64(mode.Perm()), 8), "--", path)
	if err != nil {
		return err
	}
	return chmod.Run()
}

func (s *Server) preserveUploadPermissions(ctx context.Context, containerID, user, workDir, destination, temporary string, defaultMode os.FileMode) error {
	mode := defaultMode
	if s.isStandaloneWorkspaceExec() {
		info, err := os.Stat(destination)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if err == nil {
			mode = info.Mode().Perm()
		}
	} else {
		exists, err := s.workspaceExecCommand(ctx, containerID, user, workDir, "test", "-e", destination)
		if err != nil {
			return err
		}
		err = exists.Run()
		var exit *exec.ExitError
		if err != nil && !(errors.As(err, &exit) && exit.ExitCode() == 1) {
			return err
		}
		if err == nil {
			mode, err = s.uploadFileMode(ctx, containerID, user, workDir, destination)
			if err != nil {
				return err
			}
		}
	}
	return s.chmodUpload(ctx, containerID, user, workDir, temporary, mode)
}
