//go:build darwin

package machine

import (
	"os"
	"slices"
	"testing"
)

func TestTheKernelListsTheProcessesOfAUser(t *testing.T) {
	found, err := processesOf(os.Getuid())
	if err != nil {
		t.Fatal(err)
	}
	if !slices.ContainsFunc(found, func(p process) bool { return p.pid == os.Getpid() && p.started > 0 }) {
		t.Errorf("the processes of user %d do not include this test (%d)", os.Getuid(), os.Getpid())
	}
}
