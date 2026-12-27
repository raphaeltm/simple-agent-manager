package gitrepo

import (
	"errors"
	"fmt"
	"log/slog"
	"os/exec"
	"strings"
)

// ErrGitNeedsFullClone means that the git that was asked cannot use a clone without old file contents.
var ErrGitNeedsFullClone = errors.New("this git needs a full clone")

// SupportOldGitInPartialClone makes a clone without old file contents work for git before 2.24, which
// a devcontainer image can have although the host cloned with a newer one. Such a git does not read
// remote.origin.promisor. It then takes files it should download for deleted ones, and a checkout
// reports success without them. It does read extensions.partialClone. Newer git needs neither that nor
// this function, and other tools can refuse a repository with an extension they do not know, so only
// clones used by an old git get it.
func SupportOldGitInPartialClone(run func(...string) (string, error)) error {
	// Name the file: after a rebuild with an older git, that git can refuse the repository because of the
	// extension set below. Real git 2.11 then does not read the setting any other way.
	promisor, err := run("config", "--file", ".git/config", "--get", "remote.origin.promisor")
	var exit *exec.ExitError
	if err != nil && (!errors.As(err, &exit) || exit.ExitCode() != 1) { // 1 means that it is not set.
		return fmt.Errorf("read whether the clone is filtered: %w", err)
	}
	if strings.TrimSpace(promisor) != "true" {
		return nil
	}
	output, err := run("version")
	if err != nil {
		return fmt.Errorf("read git version: %w", err)
	}
	var major, minor int
	if _, err := fmt.Sscanf(strings.TrimSpace(output), "git version %d.%d", &major, &minor); err != nil {
		return fmt.Errorf("read git version from %q: %w", output, err)
	}
	if major > 2 || (major == 2 && minor >= 24) {
		return nil
	}
	if major < 2 || minor < 17 {
		// It would refuse every command in a repository with an extension it does not know. Without the
		// extension, a checkout can report success while files are missing.
		return fmt.Errorf("git %d.%d: %w", major, minor, ErrGitNeedsFullClone)
	}
	if _, err := run("config", "--local", "extensions.partialClone", "origin"); err != nil {
		return fmt.Errorf("enable partial clone for git %d.%d: %w", major, minor, err)
	}
	slog.Info("Enabled partial clone for the old git in this workspace", "gitVersion", fmt.Sprintf("%d.%d", major, minor))
	return nil
}
