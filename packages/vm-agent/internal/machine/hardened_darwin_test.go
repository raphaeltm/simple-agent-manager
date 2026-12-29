package machine

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// On a Mac: Go's linker signs a program ad hoc without the hardened runtime, which is refused, and
// hardenBinary signs a copy so that it is accepted and Apple's own tool agrees.
func TestAMacProgramIsRefusedAsBuiltAndAcceptedOnceHardened(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "vm-agent")
	if err := os.WriteFile(path, raw, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := checkHardenedFile(path); err == nil {
		t.Fatal("the program as Go's linker signed it was accepted")
	}
	if err := hardenBinary(t.Context(), path); err != nil {
		t.Fatal(err)
	}
	if err := checkHardenedFile(path); err != nil {
		t.Fatalf("refused once hardened: %v", err)
	}
	out, err := exec.Command(codesignPath, "--display", "--verbose=1", path).CombinedOutput()
	if err != nil || !strings.Contains(string(out), "runtime") {
		t.Fatalf("codesign does not see the hardened runtime: %v: %s", err, out)
	}
	if out, err := exec.Command(path, "-test.run", "^$").CombinedOutput(); err != nil {
		t.Fatalf("the hardened program does not run: %v: %s", err, out)
	}
}
