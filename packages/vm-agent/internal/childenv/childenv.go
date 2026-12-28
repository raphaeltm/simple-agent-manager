// Package childenv builds the environment the VM agent hands to the processes it
// starts: coding agents, workspace commands, git, docker compose and the like.
//
// The VM agent's own environment can carry credentials that only the VM agent may
// use to talk to the control plane. Processes it starts run code the agent does
// not control (a coding agent, a repository's git hooks, a user's compose file),
// so those credentials must never reach them. Every site that starts a process
// from the VM agent's environment goes through Environ or Filter, and main clears
// the same names from the process environment once configuration has loaded
// (ClearProcessEnv), so a site that leaves cmd.Env nil is covered too.
package childenv

import (
	"os"
	"strings"
)

// controlPlaneOnly lists the environment variables that hold, or point at, the VM
// agent's own control-plane credentials. Keep it in sync with what
// internal/config reads: CALLBACK_TOKEN (the node callback token, or on a
// person's machine the slot secret only the local broker accepts),
// CALLBACK_TOKEN_FILE (its path on VM nodes), CALLBACK_TOKEN_FD (the descriptor a
// person's Mac hands it over on, closed once read) and BOOTSTRAP_TOKEN (the one-time
// bootstrap token).
var controlPlaneOnly = []string{
	"CALLBACK_TOKEN",
	"CALLBACK_TOKEN_FILE",
	"CALLBACK_TOKEN_FD",
	"BOOTSTRAP_TOKEN",
}

// Names returns a copy of the variable names that never reach a child process.
func Names() []string {
	return append([]string(nil), controlPlaneOnly...)
}

func isControlPlaneOnly(key string) bool {
	for _, name := range controlPlaneOnly {
		if key == name {
			return true
		}
	}
	return false
}

// Filter returns env without the control-plane-only variables. Entries are
// otherwise kept in order. The input is not modified.
func Filter(env []string) []string {
	out := make([]string, 0, len(env))
	for _, entry := range env {
		key, _, _ := strings.Cut(entry, "=")
		if isControlPlaneOnly(key) {
			continue
		}
		out = append(out, entry)
	}
	return out
}

// Environ is os.Environ without the control-plane-only variables. Use it wherever
// a child process would otherwise get os.Environ().
func Environ() []string {
	return Filter(os.Environ())
}

// ClearProcessEnv removes the control-plane-only variables from the VM agent's
// own environment. Call it once, after configuration has read them. It changes
// what os.Environ returns, and so what any child started with a nil cmd.Env
// inherits. It does not rewrite the environment block the kernel recorded at
// exec time (/proc/<pid>/environ); see HardenProcess for that.
func ClearProcessEnv() {
	for _, name := range controlPlaneOnly {
		_ = os.Unsetenv(name)
	}
}

type hardenError string

func (e hardenError) Error() string { return string(e) }

const errNotApplied = hardenError("process is still dumpable after PR_SET_DUMPABLE")
