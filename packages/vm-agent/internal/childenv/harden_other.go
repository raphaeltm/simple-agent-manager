//go:build !linux

package childenv

// HardenProcess is a no-op outside Linux. On a person's own Mac the agent gets its
// credential on a pipe instead of in its environment (CALLBACK_TOKEN_FD), and SAM
// does not renew a Mac chat's MCP token (idea 01MAW0S18AH1DVTBHE8R17RNNT).
func HardenProcess() error { return nil }

// Dumpable reports true outside Linux, where the flag does not exist.
func Dumpable() (bool, error) { return true, nil }
