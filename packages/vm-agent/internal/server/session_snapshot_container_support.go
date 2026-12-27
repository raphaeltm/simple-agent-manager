package server

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"unicode/utf8"
)

type containerSnapshotTarget struct {
	containerID string
	workDir     string
	user        string
}

var errSnapshotArtifactLimit = errors.New("snapshot artifact exceeds configured limit")

type cappedBuffer struct {
	buffer   bytes.Buffer
	maxBytes int64
	exceeded bool
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	originalLen := len(p)
	remaining := b.maxBytes - int64(b.buffer.Len())
	if remaining <= 0 {
		b.exceeded = true
		return originalLen, nil
	}
	if int64(len(p)) > remaining {
		p = p[:remaining]
		b.exceeded = true
	}
	_, _ = b.buffer.Write(p)
	return originalLen, nil
}

// snapshotCommandStderrBytes bounds the stderr kept from one snapshot/restore command.
const snapshotCommandStderrBytes = 64 * 1024

// tailBuffer keeps the LAST maxBytes written. A failing command prints its reason last, so a
// head-capped stderr buffer would discard exactly the diagnostic it exists to preserve
// (rule 53 §5c). Use cappedBuffer for stdout, where the caller needs to know it overflowed.
type tailBuffer struct {
	data      []byte
	maxBytes  int
	truncated bool
}

func newTailBuffer(maxBytes int) *tailBuffer {
	return &tailBuffer{maxBytes: maxBytes}
}

func (b *tailBuffer) Write(p []byte) (int, error) {
	originalLen := len(p)
	if b.maxBytes <= 0 {
		b.truncated = b.truncated || originalLen > 0
		return originalLen, nil
	}
	b.data = append(b.data, p...)
	if over := len(b.data) - b.maxBytes; over > 0 {
		b.data = append(b.data[:0], b.data[over:]...)
		b.truncated = true
	}
	return originalLen, nil
}

// String returns the kept tail, starting at a valid UTF-8 boundary.
func (b *tailBuffer) String() string {
	start := 0
	for start < len(b.data) && start < utf8.UTFMax && !utf8.Valid(b.data[start:]) {
		start++
	}
	return string(b.data[start:])
}

type cappedFileWriter struct {
	file      *os.File
	remaining int64
	exceeded  bool
}

func (w *cappedFileWriter) Write(p []byte) (int, error) {
	if w.remaining <= 0 {
		w.exceeded = true
		return 0, errSnapshotArtifactLimit
	}
	if int64(len(p)) > w.remaining {
		p = p[:w.remaining]
		w.exceeded = true
	}
	n, err := w.file.Write(p)
	w.remaining -= int64(n)
	if err != nil {
		return n, err
	}
	if w.exceeded {
		return n, errSnapshotArtifactLimit
	}
	return n, nil
}

func (s *Server) resolveContainerSnapshotTarget(ctx context.Context, runtime *WorkspaceRuntime) (*containerSnapshotTarget, error) {
	containerID, workDir, user, err := s.resolveContainerForWorkspaceContext(ctx, runtime.ID)
	if err != nil {
		return nil, err
	}
	return &containerSnapshotTarget{containerID: containerID, workDir: workDir, user: user}, nil
}

func (s *Server) runSnapshotWorkspaceCommand(ctx context.Context, target *containerSnapshotTarget, extraEnv []string, args ...string) ([]byte, error) {
	cmd, err := s.workspaceExecCommandWithEnv(ctx, target.containerID, target.user, target.workDir, extraEnv, args...)
	if err != nil {
		return nil, err
	}
	var stdout bytes.Buffer
	stderr := newTailBuffer(snapshotCommandStderrBytes)
	cmd.Stdout = &stdout
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		message := strings.TrimSpace(stderr.String())
		if message == "" {
			message = err.Error()
		}
		return nil, fmt.Errorf("workspace command %s failed: %s", args[0], message)
	}
	return stdout.Bytes(), nil
}

func (s *Server) runSnapshotWorkspaceCommandBounded(ctx context.Context, target *containerSnapshotTarget, maxOutputBytes int64, extraEnv []string, args ...string) ([]byte, error) {
	cmd, err := s.workspaceExecCommandWithEnv(ctx, target.containerID, target.user, target.workDir, extraEnv, args...)
	if err != nil {
		return nil, err
	}
	stdout := &cappedBuffer{maxBytes: maxOutputBytes}
	stderr := newTailBuffer(snapshotCommandStderrBytes)
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		message := strings.TrimSpace(stderr.String())
		if message == "" {
			message = err.Error()
		}
		return nil, fmt.Errorf("workspace command %s failed: %s", args[0], message)
	}
	if stdout.exceeded {
		return nil, fmt.Errorf("workspace command %s output exceeds snapshot inventory limit", args[0])
	}
	return stdout.buffer.Bytes(), nil
}

func (s *Server) removeContainerSnapshotPath(target *containerSnapshotTarget, path string) {
	_, _ = s.runSnapshotWorkspaceCommand(context.Background(), target, nil, "rm", "-f", "--", path)
}

func (s *Server) containerSnapshotArtifactSize(ctx context.Context, target *containerSnapshotTarget, containerPath string) (int64, error) {
	statOutput, err := s.runSnapshotWorkspaceCommand(ctx, target, nil, "stat", "-c", "%s", "--", containerPath)
	if err != nil {
		return 0, err
	}
	size, err := strconv.ParseInt(strings.TrimSpace(string(statOutput)), 10, 64)
	if err != nil || size < 0 {
		return 0, fmt.Errorf("invalid container snapshot artifact size")
	}
	return size, nil
}

func (s *Server) copyContainerSnapshotArtifact(ctx context.Context, target *containerSnapshotTarget, containerPath, localPattern string, maxBytes int64) (string, error) {
	size, err := s.containerSnapshotArtifactSize(ctx, target, containerPath)
	if err != nil {
		return "", err
	}
	if maxBytes > 0 && size > maxBytes {
		return "", fmt.Errorf("snapshot artifact exceeds remaining budget: %d > %d", size, maxBytes)
	}

	file, err := os.CreateTemp("", localPattern)
	if err != nil {
		return "", err
	}
	localPath := file.Name()
	cmd, err := s.workspaceExecCommand(ctx, target.containerID, target.user, target.workDir, "cat", "--", containerPath)
	if err != nil {
		_ = file.Close()
		_ = os.Remove(localPath)
		return "", err
	}
	var stderr bytes.Buffer
	writer := &cappedFileWriter{file: file, remaining: maxBytes}
	cmd.Stdout = writer
	cmd.Stderr = &stderr
	runErr := cmd.Run()
	closeErr := file.Close()
	if runErr != nil || closeErr != nil || writer.exceeded {
		_ = os.Remove(localPath)
		if writer.exceeded {
			return "", fmt.Errorf("snapshot artifact exceeds remaining budget")
		}
		if runErr != nil {
			return "", fmt.Errorf("copy container snapshot artifact: %w: %s", runErr, strings.TrimSpace(stderr.String()))
		}
		return "", closeErr
	}
	info, err := os.Stat(localPath)
	if err != nil || info.Size() != size {
		_ = os.Remove(localPath)
		return "", fmt.Errorf("container snapshot artifact size changed during copy")
	}
	return localPath, nil
}
