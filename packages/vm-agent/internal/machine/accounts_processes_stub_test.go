//go:build !(integration && darwin)

package machine

import (
	"context"
	"os"
	"testing"
)

// TestMain keeps the unit tests off the processes of this computer. The live tests on a Mac
// (integration && darwin) keep the real ones, so that they see what kill and running really do.
func TestMain(m *testing.M) {
	bootOut = func(context.Context, int) error { return nil }
	processUsers = func() ([]int, error) { return nil, nil }
	userProcesses = func(int) ([]process, error) { return nil, nil }
	endProcess = func(int, process) error { return nil }
	endAllAs = func(context.Context, accountLauncher, int) {}
	os.Exit(m.Run())
}
