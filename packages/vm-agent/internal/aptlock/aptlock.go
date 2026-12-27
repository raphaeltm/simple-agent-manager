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
//
// A flock that rejects -w (some BusyBox builds) also fails open, unlocked. Only the agent's
// apt branch and the gh install take the lock, and on Alpine the agent install never uses apt.
const Prelude = `{ mkdir -p /var/lock 2>/dev/null || true; }; ` +
	`if command -v flock >/dev/null 2>&1 && ( : >>` + LockPath + ` ) 2>/dev/null; then ` +
	`exec 9>>` + LockPath + `; flock -w ` + LockWaitSeconds + ` 9 || true; fi; `

// LockPath is the lock file every participant must agree on, inside the container.
const LockPath = "/var/lock/sam-apt.lock"

// LockWaitSeconds is the longest a script waits for the lock before continuing unlocked. It
// matches the default GitHub CLI install attempt (config.DefaultGitHubCLIInstallTimeout):
// waiting longer than an attempt may run would only outlive the attempt that waits.
const LockWaitSeconds = "300"

// Release drops the lock Prelude took, for a script that has more to do after its package
// steps. Closing the descriptor is harmless when Prelude did not open it.
const Release = `exec 9>&-; `
