package server

import (
	"bytes"
	"context"
	"fmt"
	"github.com/workspace/vm-agent/internal/childenv"
	"github.com/workspace/vm-agent/internal/config"
	"os/exec"
)

// Snapshot probes need the protocol capability on stderr as well as advertised
// refs on stdout. Never put tracing on stdout: a local upload-pack inherits it
// and would corrupt the transport. Packet data is parsed in memory, never logged.
func snapshotRemoteAdvertisement(ctx context.Context, workDir string, server *Server, target *containerSnapshotTarget) (string, error) {
	args := append(append([]string{}, snapshotStalledDownloadOptions...), "-c", "protocol.version=2", "ls-remote", "--symref", "--", "origin", "HEAD", "refs/tags/archive/*")
	var cmd *exec.Cmd
	if target == nil && server.isStandaloneWorkspaceExec() {
		target = &containerSnapshotTarget{workDir: workDir}
	}
	if target == nil {
		cmd = exec.CommandContext(ctx, standaloneGitBinaryPath, args...)
		cmd.Dir = workDir
		cmd.Env = append(childenv.Environ(), "GIT_TRACE_PACKET=1")
	} else {
		var err error
		cmd, err = server.workspaceExecCommandWithEnv(ctx, target.containerID, target.user, target.workDir, []string{"GIT_TRACE_PACKET=1"}, append([]string{"git"}, args...)...)
		if err != nil {
			return "", fmt.Errorf("prepare snapshot remote probe: %w", err)
		}
	}
	cmd.WaitDelay = config.DefaultSessionSnapshotProgressReportTimeout
	if server != nil {
		cmd.WaitDelay = server.sessionSnapshotProgressReportTimeout()
	}
	var stdout bytes.Buffer
	// Cap traces without echoing any private packet data on a failed probe.
	stderr := &cappedBuffer{maxBytes: snapshotBundleHeaderMaxBytes}
	cmd.Stdout, cmd.Stderr = &stdout, stderr
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("snapshot remote advertisement failed: %w", err)
	}
	return stdout.String() + "\n" + stderr.buffer.String(), nil
}
