// Package aptlock serializes the package installs SAM starts inside a workspace container.
//
// The GitHub CLI install (bootstrap.EnsureGitHubCLI) runs in the background while the agent
// starts, and the agent's own install (acp.agentInstallScript) runs apt when the container's
// Node is too old. apt fails at once when another apt holds its lock, and the agent install
// also deletes the GitHub CLI apt source, so the two must not overlap.
package aptlock

// Prelude takes an exclusive lock that lasts until the calling shell exits. It is a POSIX sh
// fragment for scripts run as root in the container. It never makes a script fail: without
// flock (some minimal images), with an unwritable lock file, or after the wait, the script
// continues unlocked, exactly as before the lock existed. The probe runs in a subshell
// because a failed `exec` redirection would exit a non-interactive sh.
const Prelude = `{ mkdir -p /var/lock 2>/dev/null || true; }; ` +
	`if command -v flock >/dev/null 2>&1 && ( : >>/var/lock/sam-apt.lock ) 2>/dev/null; then ` +
	`exec 9>>/var/lock/sam-apt.lock; flock -w 300 9 || true; fi; `
