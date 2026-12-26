package gitrepo

import (
	"fmt"
	"log/slog"
	"strings"
)

// SupportOldGitInPartialClone makes a clone without old file contents work for git before 2.24, which
// a devcontainer image can have although the host cloned with a newer one. Such a git does not read
// remote.origin.promisor. It then takes files it should download for deleted ones, and a checkout
// reports success without them. It does read extensions.partialClone. Newer git needs neither that nor
// this function, and other tools can refuse a repository with an extension they do not know, so only
// clones used by an old git get it.
func SupportOldGitInPartialClone(run func(...string) (string, error)) error {
	promisor, err := run("config", "--get", "remote.origin.promisor")
	if err != nil || strings.TrimSpace(promisor) != "true" {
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
		// It would refuse every command in a repository with an extension it does not know.
		return fmt.Errorf("git %d.%d does not support partial clones: files can be missing after a checkout", major, minor)
	}
	if _, err := run("config", "--local", "extensions.partialClone", "origin"); err != nil {
		return fmt.Errorf("enable partial clone for git %d.%d: %w", major, minor, err)
	}
	slog.Info("Enabled partial clone for the old git in this workspace", "gitVersion", fmt.Sprintf("%d.%d", major, minor))
	return nil
}
