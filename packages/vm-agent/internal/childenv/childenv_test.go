package childenv

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

const fakeCredential = "fake-node-credential-for-tests"

func TestFilterRemovesControlPlaneCredentialsAndKeepsTheRest(t *testing.T) {
	in := []string{
		"PATH=/usr/bin",
		"CALLBACK_TOKEN=" + fakeCredential,
		"CALLBACK_TOKEN_FILE=/etc/sam/callback-token",
		"CALLBACK_TOKEN_FD=3",
		"BOOTSTRAP_TOKEN=" + fakeCredential,
		"CALLBACK_TOKENX=kept-different-name",
		"HOME=/home/node",
	}
	got := Filter(in)
	want := []string{"PATH=/usr/bin", "CALLBACK_TOKENX=kept-different-name", "HOME=/home/node"}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("Filter() = %q, want %q", got, want)
	}
	if len(in) != 7 || in[1] != "CALLBACK_TOKEN="+fakeCredential {
		t.Fatal("Filter modified its input")
	}
}

func TestEnvironOmitsCredentialsFromTheProcessEnvironment(t *testing.T) {
	t.Setenv("CALLBACK_TOKEN", fakeCredential)
	t.Setenv("BOOTSTRAP_TOKEN", fakeCredential)
	t.Setenv("CALLBACK_TOKEN_FILE", "/etc/sam/callback-token")
	t.Setenv("SAM_CHILDENV_LIVENESS", "present")
	env := strings.Join(Environ(), "\n")
	if strings.Contains(env, fakeCredential) || strings.Contains(env, "CALLBACK_TOKEN_FILE=") {
		t.Fatal("Environ() still carries a control-plane credential")
	}
	if !strings.Contains(env, "SAM_CHILDENV_LIVENESS=present") {
		t.Fatal("Environ() dropped an ordinary variable")
	}
}

// A child started with a nil cmd.Env inherits the process environment. After
// ClearProcessEnv it must not see the credentials, while ordinary variables
// still arrive.
func TestClearProcessEnvCoversChildrenWithNilEnv(t *testing.T) {
	t.Setenv("CALLBACK_TOKEN", fakeCredential)
	t.Setenv("BOOTSTRAP_TOKEN", fakeCredential)
	t.Setenv("SAM_CHILDENV_LIVENESS", "present")
	ClearProcessEnv()
	out, err := exec.Command("sh", "-c", "env").Output()
	if err != nil {
		t.Fatalf("run env: %v", err)
	}
	if strings.Contains(string(out), fakeCredential) {
		t.Fatal("child with nil Env inherited a control-plane credential")
	}
	if !strings.Contains(string(out), "SAM_CHILDENV_LIVENESS=present") {
		t.Fatal("child did not run or lost its ordinary environment")
	}
}

// The protection HardenProcess adds is observable from outside: another process
// of the same user can read a dumpable process's /proc/<pid>/environ, and cannot
// once the process has marked itself non-dumpable.
func TestHardenProcessBlocksSameUserReadsOfEnviron(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("/proc protections are Linux-only")
	}
	if os.Geteuid() == 0 {
		t.Skip("root bypasses the dumpable check, so the test cannot observe it")
	}
	for _, tc := range []struct {
		name     string
		harden   bool
		readable bool
	}{
		{name: "dumpable control", harden: false, readable: true},
		{name: "hardened", harden: true, readable: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			ready := filepath.Join(dir, "ready")
			cmd := exec.Command(os.Args[0], "-test.run=^TestHardenProcessHelper$")
			cmd.Env = append(os.Environ(),
				"SAM_CHILDENV_HELPER=1",
				"SAM_CHILDENV_READY="+ready,
				"SAM_CHILDENV_HARDEN="+map[bool]string{true: "1", false: "0"}[tc.harden],
				"CALLBACK_TOKEN="+fakeCredential)
			stdin, err := cmd.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = stdin.Close(); _ = cmd.Wait() }()
			waitForFile(t, ready)
			data, readErr := os.ReadFile(filepath.Join("/proc", itoa(cmd.Process.Pid), "environ"))
			if tc.readable {
				if readErr != nil || !strings.Contains(string(data), "CALLBACK_TOKEN=") {
					t.Fatalf("control: expected to read the dumpable helper's environ, err=%v", readErr)
				}
				return
			}
			if readErr == nil && strings.Contains(string(data), fakeCredential) {
				t.Fatal("hardened helper's environ was readable by the same user")
			}
			if readErr == nil && len(data) > 0 {
				t.Fatal("hardened helper's environ returned data")
			}
		})
	}
}

// TestHardenProcessHelper is the child process for the test above.
func TestHardenProcessHelper(t *testing.T) {
	if os.Getenv("SAM_CHILDENV_HELPER") != "1" {
		t.Skip("helper process only")
	}
	if os.Getenv("SAM_CHILDENV_HARDEN") == "1" {
		if err := HardenProcess(); err != nil {
			t.Fatalf("HardenProcess: %v", err)
		}
		if dumpable, err := Dumpable(); err != nil || dumpable {
			t.Fatalf("still dumpable after HardenProcess: %v %v", dumpable, err)
		}
	}
	if err := os.WriteFile(os.Getenv("SAM_CHILDENV_READY"), []byte("ok"), 0o600); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 1)
	_, _ = os.Stdin.Read(buf) // block until the parent closes stdin
}

func waitForFile(t *testing.T, path string) {
	t.Helper()
	for i := 0; i < 500; i++ {
		if _, err := os.Stat(path); err == nil {
			return
		}
		sleepBriefly()
	}
	t.Fatalf("helper never became ready")
}
