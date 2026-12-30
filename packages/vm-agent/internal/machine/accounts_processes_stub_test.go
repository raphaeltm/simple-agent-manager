//go:build !(integration && darwin)

package machine

import (
	"context"
	"os"
	"path/filepath"
)

// stubTheKernel keeps the unit tests off the processes, cron, at, launchd, mail and file entries of this computer,
// and gives them a janitor that finds every user clear unless a test plants something. The live
// tests on a Mac (integration && darwin) keep the real ones, so that they see what the release
// really does. The func it returns removes what it made.
func stubTheKernel() func() {
	root, err := os.MkdirTemp("", "sam-schedules-")
	if err != nil {
		panic(err)
	}
	scheduleRoot, launchdRecords, mailRoot = filepath.Join(root, "at"), filepath.Join(root, "launchd"), filepath.Join(root, "mail")
	inventoryRoot = filepath.Join(root, "volume") // an empty disk to list the folders open to everybody on
	for _, dir := range []string{filepath.Join(scheduleRoot, "tabs"), filepath.Join(scheduleRoot, "jobs"), filepath.Join(scheduleRoot, "spool"), launchdRecords, mailRoot, inventoryRoot} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			panic(err)
		}
	}
	janitor = &plantedJanitor{}
	// launchd's list comes from the tests' hostOutput, with the real limit on what is read.
	launchdList = func(ctx context.Context, id string) (string, bool, error) {
		out, err := hostOutput(ctx, "/bin/launchctl", "print-disabled", "user/"+id)
		return out, len(out) <= launchdListLimit, err
	}
	bootOut = func(context.Context, int) error { return nil }
	processUsers = func() ([]int, error) { return nil, nil }
	userProcesses = func(int) ([]process, error) { return nil, nil }
	endProcess = func(int, process) error { return nil }
	endAllAs = func(context.Context, accountLauncher, int) {}
	// The clear's tools (crontab, atrm, ipcrm, diskutil, launchctl enable) never run on this computer: a
	// test that wants them sees its own stand-in.
	hostRun = func(context.Context, string, ...string) error { return nil }
	runAs = func(context.Context, int, string, ...string) error { return nil }
	// macOS's lists of entries (ls -le, chmod +a) only run on a Mac; tests on one use onAMac's.
	accessLists = &listedEntries{lists: map[string][]string{}}
	// The clear of a released user deletes what that user owns in the shared places, and a test's user
	// is the one running it: never let a test reach the real /tmp.
	shared, err := os.MkdirTemp("", "sam-shared-")
	if err != nil {
		panic(err)
	}
	sharedFolders = []string{shared}
	return func() { _ = os.RemoveAll(root); _ = os.RemoveAll(shared) }
}
