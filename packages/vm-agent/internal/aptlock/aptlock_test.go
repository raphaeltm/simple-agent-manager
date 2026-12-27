package aptlock

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func preludeAt(dir string) string { return strings.ReplaceAll(Prelude, "/var/lock", dir) }

// Two scripts that start with the prelude never overlap: the second waits for the first.
func TestPreludeSerializesScripts(t *testing.T) {
	if _, err := exec.LookPath("flock"); err != nil {
		t.Skip("flock not available")
	}
	dir := t.TempDir()
	release := filepath.Join(dir, "release")
	holding := filepath.Join(dir, "holding")
	second := filepath.Join(dir, "second")

	first := exec.Command("/bin/sh", "-c", preludeAt(dir)+"touch "+holding+"; while [ ! -e "+release+" ]; do sleep 0.05; done")
	if err := first.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = os.WriteFile(release, nil, 0o600)
		_ = first.Wait()
	})
	waitForFile(t, holding)

	next := exec.Command("/bin/sh", "-c", preludeAt(dir)+"touch "+second)
	if err := next.Start(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
	if _, err := os.Stat(second); err == nil {
		t.Fatal("the second script ran while the first held the lock")
	}
	if err := os.WriteFile(release, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := next.Wait(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(second); err != nil {
		t.Fatal("the second script never ran after the lock was released")
	}
}

// After Release, the rest of a script runs unlocked: another script can take the lock while
// it is still running (the agent install's npm step must not hold up the gh install).
func TestReleaseLetsTheNextScriptRunBeforeTheFirstEnds(t *testing.T) {
	if _, err := exec.LookPath("flock"); err != nil {
		t.Skip("flock not available")
	}
	dir := t.TempDir()
	finish := filepath.Join(dir, "finish")
	released := filepath.Join(dir, "released")
	second := filepath.Join(dir, "second")

	first := exec.Command("/bin/sh", "-c", preludeAt(dir)+Release+"touch "+released+"; while [ ! -e "+finish+" ]; do sleep 0.05; done")
	if err := first.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = os.WriteFile(finish, nil, 0o600)
		_ = first.Wait()
	})
	waitForFile(t, released)

	next := exec.Command("/bin/sh", "-c", preludeAt(dir)+"touch "+second)
	if err := next.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- next.Wait() }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the second script still waited for a lock the first had released")
	}
	if _, err := os.Stat(second); err != nil {
		t.Fatal("the second script did not run")
	}
}

// Without flock, or when the lock file cannot be written, the script still runs.
func TestPreludeNeverFailsTheScript(t *testing.T) {
	t.Run("no flock", func(t *testing.T) {
		bin := t.TempDir()
		for _, tool := range []string{"mkdir", "touch"} {
			path, err := exec.LookPath(tool)
			if err != nil {
				t.Skip(tool + " not available")
			}
			if err := os.Symlink(path, filepath.Join(bin, tool)); err != nil {
				t.Fatal(err)
			}
		}
		marker := filepath.Join(t.TempDir(), "ran")
		cmd := exec.Command("/bin/sh", "-c", preludeAt(t.TempDir())+"touch "+marker)
		cmd.Env = []string{"PATH=" + bin}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("script failed without flock: %v: %s", err, out)
		}
		if _, err := os.Stat(marker); err != nil {
			t.Fatal("script body did not run without flock")
		}
	})
	t.Run("unwritable lock", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root can write anywhere")
		}
		marker := filepath.Join(t.TempDir(), "ran")
		cmd := exec.Command("/bin/sh", "-c", preludeAt("/proc/sam-no-such-dir")+"touch "+marker)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("script failed with an unwritable lock: %v: %s", err, out)
		}
		if _, err := os.Stat(marker); err != nil {
			t.Fatal("script body did not run with an unwritable lock")
		}
	})
}

func waitForFile(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("%s never appeared", path)
}
