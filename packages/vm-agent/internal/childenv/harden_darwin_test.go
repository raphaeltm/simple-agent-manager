package childenv

import (
	"os"
	"os/exec"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

// The kernel's verdict on this test process agrees with how its program is signed: refused as Go's
// linker leaves it (signed without the hardened runtime, or unsigned), accepted once signed with the
// hardened runtime. Run it both ways on a Mac.
func TestHardenProcessFollowsTheProgramsSignature(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command("/usr/bin/codesign", "--display", "--verbose=1", self).CombinedOutput()
	var hardened bool
	switch {
	case err == nil:
		hardened = strings.Contains(string(out), "runtime")
	case strings.Contains(string(out), "not signed at all"):
		// Go's linker signs only arm64 programs, so on an Intel Mac the test program is unsigned:
		// not hardened, and the kernel must refuse it.
	default:
		t.Fatalf("codesign: %v: %s", err, out)
	}
	err = HardenProcess()
	if hardened && err != nil {
		t.Fatalf("signed with the hardened runtime, but refused: %v", err)
	}
	if !hardened && err == nil {
		t.Fatal("signed without the hardened runtime, but accepted")
	}
	if err == nil {
		var core unix.Rlimit
		if err := unix.Getrlimit(unix.RLIMIT_CORE, &core); err != nil || core.Cur != 0 || core.Max != 0 {
			t.Fatalf("accepted, but the core file limit is %d/%d (%v)", core.Cur, core.Max, err)
		}
	}
	t.Logf("hardened=%v verdict=%v", hardened, err)
}
