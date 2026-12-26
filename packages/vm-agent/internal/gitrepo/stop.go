package gitrepo

import (
	"os/exec"
	"syscall"

	"github.com/workspace/vm-agent/internal/config"
)

// StopWithHelpers makes the end of cmd's context stop git together with the download helpers it
// started. Without this only git itself is stopped: a helper that is still receiving keeps the output
// open, and later writes into a directory that was cleared for the next clone. Call it before Start.
func StopWithHelpers(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = config.DefaultSessionSnapshotProgressReportTimeout
}
