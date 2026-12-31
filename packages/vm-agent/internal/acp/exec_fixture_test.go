package acp

import (
	"os"
	"syscall"
)

// writeExecFixture writes a test fixture that a test will later execute.
// New tests in this package that write an executable file should use it too.
//
// It holds syscall.ForkLock for reading while the file is open for writing.
// Go takes ForkLock for writing around every fork made through os/exec or
// syscall, so no child started that way can inherit the write descriptor.
// Without the lock, a sibling parallel test that forks at that moment leaves
// a child holding the descriptor until the child execs, and executing the
// fixture in that window fails with ETXTBSY ("text file busy").
func writeExecFixture(path string, data []byte, perm os.FileMode) error {
	syscall.ForkLock.RLock()
	defer syscall.ForkLock.RUnlock()
	return os.WriteFile(path, data, perm)
}
