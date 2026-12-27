package bootstrap

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Running the real script (into a temporary directory instead of /etc/apt) proves the apt
// config it writes makes apt wait for another apt's lock: the background gh install and the
// agent or user may run apt at the same time.
func TestAptRetryConfigWaitsForTheDpkgLock(t *testing.T) {
	dir := t.TempDir()
	script := strings.ReplaceAll(aptRetryConfigScript, "/etc/apt/apt.conf.d", dir)
	if script == aptRetryConfigScript {
		t.Fatal("the script no longer writes to /etc/apt/apt.conf.d")
	}
	if out, err := exec.Command("sh", "-c", script).CombinedOutput(); err != nil {
		t.Fatalf("script failed: %v: %s", err, out)
	}
	written, err := os.ReadFile(filepath.Join(dir, "80-retries"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`DPkg::Lock::Timeout "120";`, `Acquire::Retries "3";`} {
		if !strings.Contains(string(written), want+"\n") {
			t.Fatalf("apt config %q is missing the line %q", written, want)
		}
	}
}
