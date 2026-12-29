//go:build !(integration && darwin)

package machine

import (
	"context"
	"os"
)

// stubTheKernel keeps the unit tests off the processes of this computer. The live tests on a Mac
// (integration && darwin) keep the real ones, so that they see what kill and running really do.
func stubTheKernel() {
	bootOut = func(context.Context, int) error { return nil }
	processUsers = func() ([]int, error) { return nil, nil }
	userProcesses = func(int) ([]process, error) { return nil, nil }
	endProcess = func(int, process) error { return nil }
	endAllAs = func(context.Context, accountLauncher, int) {}
	// The clear of a released user deletes what that user owns in the shared places, and a test's user
	// is the one running it: never let a test reach the real /tmp.
	shared, err := os.MkdirTemp("", "sam-shared-")
	if err != nil {
		panic(err)
	}
	sharedFolders = []string{shared}
}
