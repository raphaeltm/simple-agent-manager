package bootstrap

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"

	"github.com/workspace/vm-agent/internal/childenv"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/gitrepo"
)

var hostGitBinaryPath = gitBinaryPath // Tests substitute a local transport wrapper.

// hostGitCommand is the only launcher for Git in the VM checkout. Rootless Git and
// the devcontainer CLI use the same ordinary account. Never run privileged Git
// in that account's repository, including on retry, restart or history repair.
func hostGitCommand(ctx context.Context, cfg *config.Config, args ...string) (*exec.Cmd, error) {
	u, err := devcontainerUserFor(cfg)
	if err != nil {
		return nil, err
	}
	cmd := exec.CommandContext(ctx, hostGitBinaryPath, args...)
	gitrepo.StopWithHelpers(cmd)
	cmd.Env = childenv.Environ()
	if u != nil {
		// StopWithHelpers installs the process group. Add credentials afterwards:
		// replacing SysProcAttr would silently discard one of these protections.
		cmd.SysProcAttr.Credential = &syscall.Credential{Uid: u.uid, Gid: u.gid, Groups: u.groups}
		cmd.Env = append(ordinaryUserEnv(u), "GIT_TERMINAL_PROMPT=0")
		cmd.Dir = "/"
	}
	return cmd, nil
}

// prepareFreshCheckoutUser hands only an empty root to the ordinary account.
// The sibling unfinished marker stays host-owned, as does the parent, so the
// account cannot replace the root whose device/inode deletion has recorded.
// Call under the workspace lifecycle lock, after clearing an unfinished clone.
// Existing completed checkouts never pass here: preserve their edits and modes.
func prepareFreshCheckoutUser(cfg *config.Config, u *devcontainerUser) error {
	if u == nil {
		return nil
	}
	if err := os.MkdirAll(cfg.WorkspaceDir, 0o755); err != nil {
		return err
	}
	root, err := os.OpenRoot(cfg.WorkspaceDir)
	if err != nil {
		return err
	}
	defer root.Close()
	f, err := root.Open(".")
	if err != nil {
		return err
	}
	defer f.Close()
	entries, err := f.Readdirnames(1)
	if len(entries) != 0 {
		return fmt.Errorf("refuse ownership handoff of nonempty checkout %s", filepath.Base(cfg.WorkspaceDir))
	}
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	return f.Chown(int(u.uid), int(u.gid))
}
