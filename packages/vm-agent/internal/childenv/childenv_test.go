package childenv

import (
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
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

// The same holds for the process's memory: a same-user process finds the credential the process was
// started with in a dumpable process's memory (/proc/<pid>/mem), and can open neither a hardened
// process's memory nor its map. The protection is the process's dumpable flag, whichever process
// reads, so it covers what the process holds anywhere in its memory. On a person's
// own Linux machine this is what keeps a coding agent from the slot agent's workspace credential
// (acp.prepareAIRoute).
func TestHardenProcessBlocksSameUserReadsOfMemory(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("/proc protections are Linux-only")
	}
	if os.Geteuid() == 0 {
		t.Skip("root bypasses the dumpable check, so the test cannot observe it")
	}
	if scope, err := os.ReadFile("/proc/sys/kernel/yama/ptrace_scope"); err == nil && strings.TrimSpace(string(scope)) != "0" && strings.TrimSpace(string(scope)) != "1" {
		t.Skip("Yama forbids reading even a dumpable child's memory, so the control cannot run")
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
			proc := filepath.Join("/proc", itoa(cmd.Process.Pid))
			found, err := stackHolds(proc, fakeCredential)
			if tc.readable {
				if err != nil || !found {
					t.Fatalf("control: expected to find the credential in the dumpable helper's memory, found=%v err=%v", found, err)
				}
				return
			}
			if found {
				t.Fatal("hardened helper's memory was readable by the same user")
			}
			if !errors.Is(err, fs.ErrPermission) {
				t.Fatalf("reading the hardened helper's memory failed with %v, want a permission error", err)
			}
			// Each file separately: the map read failing must not hide an open memory file. A
			// permission error, not any error: a helper that exited would also fail to open.
			for _, name := range []string{"maps", "mem"} {
				f, openErr := os.Open(filepath.Join(proc, name))
				if openErr == nil {
					_ = f.Close()
					t.Fatalf("hardened helper's %s opened for the same user", name)
				}
				if !errors.Is(openErr, fs.ErrPermission) {
					t.Fatalf("opening the hardened helper's %s failed with %v, want a permission error", name, openErr)
				}
			}
		})
	}
}

// stackHolds reads the [stack] mapping of the process at proc through /proc/<pid>/mem and reports
// whether it contains needle (a process's environment strings sit at the top of its stack).
func stackHolds(proc, needle string) (bool, error) {
	maps, err := os.ReadFile(filepath.Join(proc, "maps"))
	if err != nil {
		return false, err
	}
	var start, end uint64
	for _, line := range strings.Split(string(maps), "\n") {
		if strings.HasSuffix(line, "[stack]") {
			lo, hi, _ := strings.Cut(strings.Fields(line)[0], "-")
			start, _ = strconv.ParseUint(lo, 16, 64)
			end, _ = strconv.ParseUint(hi, 16, 64)
		}
	}
	if end <= start {
		return false, errors.New("no stack mapping listed")
	}
	mem, err := os.Open(filepath.Join(proc, "mem"))
	if err != nil {
		return false, err
	}
	defer mem.Close()
	buf := make([]byte, end-start)
	n, err := mem.ReadAt(buf, int64(start))
	if n == 0 && err != nil {
		return false, err
	}
	return strings.Contains(string(buf[:n]), needle), nil
}

// TestHardenProcessHelper is the child process for the tests above.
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
