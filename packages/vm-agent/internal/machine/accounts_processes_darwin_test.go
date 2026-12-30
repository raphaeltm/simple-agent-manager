//go:build darwin

package machine

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func TestTheKernelListsTheProcessesOfAUser(t *testing.T) {
	if os.Getuid() == 0 {
		// processesOf never lists a process whose real and saved IDs are root's, so under sudo this
		// test is in the full list as root and not in root's chat processes.
		all, err := readProcesses()
		if err != nil {
			t.Fatal(err)
		}
		if !slices.ContainsFunc(all, func(p processInfo) bool { return p.pid == os.Getpid() && p.ruid == 0 && p.started > 0 }) {
			t.Errorf("the kernel's list does not hold this test (%d) as root", os.Getpid())
		}
		found, err := processesOf(0)
		if err != nil {
			t.Fatal(err)
		}
		if slices.ContainsFunc(found, func(p process) bool { return p.pid == os.Getpid() }) {
			t.Errorf("root's own process %d is listed as a chat's", os.Getpid())
		}
		return
	}
	found, err := processesOf(os.Getuid())
	if err != nil {
		t.Fatal(err)
	}
	// The kernel keeps the first 16 bytes of the program's name, which the log shows.
	name := filepath.Base(os.Args[0])
	if !slices.ContainsFunc(found, func(p process) bool {
		return p.pid == os.Getpid() && p.started > 0 && p.command != "" && strings.HasPrefix(name, p.command)
	}) {
		t.Errorf("the processes of user %d do not include this test (%d, %q): %+v", os.Getuid(), os.Getpid(), name, found)
	}
}

func TestAProcessListThatKeepsGrowingIsAnErrorAfterItsReads(t *testing.T) {
	real := kernelProcessList
	t.Cleanup(func() { kernelProcessList = real })

	reads := 0
	kernelProcessList = func() ([]byte, error) { reads++; return nil, unix.ENOMEM }
	if _, err := readProcesses(); err == nil || !strings.Contains(err.Error(), "kept growing") {
		t.Fatalf("a list that always grows gave %v", err)
	}
	if reads != processListReads {
		t.Errorf("%d reads, want %d", reads, processListReads)
	}

	reads = 0
	kernelProcessList = func() ([]byte, error) {
		reads++
		if reads < processListReads {
			return nil, unix.ENOMEM
		}
		return real()
	}
	all, err := readProcesses()
	if err != nil {
		t.Fatalf("a list read on its last try gave %v", err)
	}
	if !slices.ContainsFunc(all, func(p processInfo) bool { return p.pid == os.Getpid() }) {
		t.Error("the list read on its last try does not hold this test")
	}
}
