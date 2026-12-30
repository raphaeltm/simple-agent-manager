package main

import (
	"errors"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/childenv"
	"github.com/workspace/vm-agent/internal/config"
)

// TestChatProcessLimitHelper is the agent's start in its own process: lowering a limit cannot be
// undone. It loads the configuration as main does, then a child shell reads back the limit it got.
// With SAM_LIMIT_HELPER_SPAWN set it then starts up to that many sleeps, and reports how many
// started before the first refusal.
func TestChatProcessLimitHelper(t *testing.T) {
	if os.Getenv("SAM_LIMIT_HELPER") == "" {
		t.Skip("helper process only")
	}
	spawn, _ := strconv.Atoi(os.Getenv("SAM_LIMIT_HELPER_SPAWN"))
	if _, err := loadAgentConfig(); err != nil {
		os.Stdout.WriteString("start_error=" + err.Error() + "\n")
		return
	}
	out, err := exec.Command("/bin/sh", "-c", "echo limit=$(ulimit -u)/$(ulimit -Hu)").Output()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout.Write(out)
	if spawn == 0 {
		return
	}
	var started []*exec.Cmd
	defer func() {
		for _, cmd := range started {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	}()
	for range spawn {
		cmd := exec.Command("/bin/sleep", "30")
		if err := cmd.Start(); err != nil {
			os.Stdout.WriteString("refused=" + strconv.FormatBool(errors.Is(err, syscall.EAGAIN)) + " " + err.Error() + "\n")
			break
		}
		started = append(started, cmd)
	}
	os.Stdout.WriteString("started=" + strconv.Itoa(len(started)) + "\n")
}

func runLimitHelper(t *testing.T, role, value string, spawn int) string {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestChatProcessLimitHelper$", "-test.v")
	cmd.Env = append(os.Environ(),
		"SAM_LIMIT_HELPER=1",
		"SAM_LIMIT_HELPER_SPAWN="+strconv.Itoa(spawn),
		"NODE_ROLE="+role,
		"NODE_ID=node-test",
		"CONTROL_PLANE_URL=https://api.example.com",
		"CALLBACK_TOKEN=fake-node-credential-for-limit-tests",
	)
	cmd.Env = append(cmd.Env, childenv.ChatProcessLimitEnv+"="+value)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("helper failed: %v\n%s", err, out)
	}
	return string(out)
}

// ownLimit is this test process's limit, as the helper's child shell prints it.
func ownLimit(t *testing.T) string {
	t.Helper()
	out, err := exec.Command("/bin/sh", "-c", "echo limit=$(ulimit -u)/$(ulimit -Hu)").Output()
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(out))
}

// helperLimit is the limit the helper's child read back. A start the hardened runtime refused, as for
// an unsigned test binary on a Mac, skips: sign it first (codesign -s - -o runtime -f <binary>).
func helperLimit(t *testing.T, out string) string {
	t.Helper()
	for _, line := range strings.Split(out, "\n") {
		if strings.HasPrefix(line, "limit=") {
			return line
		}
		if reason, ok := strings.CutPrefix(line, "start_error="); ok {
			if strings.Contains(reason, "hardened runtime") {
				t.Skip("the test binary lacks the hardened runtime: " + reason)
			}
			t.Fatalf("the agent refused to start: %s", reason)
		}
	}
	t.Fatalf("the helper read back no limit:\n%s", out)
	return ""
}

// On a Mac a chat's agent caps its user's processes before it starts anything, at the default when the
// setting is missing or bad; the setting can lower or raise the cap up to what the account may have.
func TestChatProcessLimitThroughAgentStart(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("the cap is set on a Mac only; TestChatProcessLimitIsNotSetOutsideAMac covers the rest")
	}
	ceiling := strconv.FormatUint(childenv.PerUserProcessCeiling(), 10)
	for _, tc := range []struct{ value, want string }{
		{"", "limit=1024/1024"},
		{"300", "limit=300/300"},
		{"2000", "limit=2000/2000"},
		{"0", "limit=1024/1024"},
		{"-5", "limit=1024/1024"},
		{"lots", "limit=1024/1024"},
		{"99999999", "limit=" + ceiling + "/" + ceiling},
	} {
		t.Run("value="+tc.value, func(t *testing.T) {
			if got := helperLimit(t, runLimitHelper(t, config.RoleStandalone, tc.value, 0)); got != tc.want {
				t.Errorf("%s=%q: the chat got %s, want %s", childenv.ChatProcessLimitEnv, tc.value, got, tc.want)
			}
		})
	}
}

// The cap stops new processes, and only those: a chat at its cap is refused a new one with
// "resource temporarily unavailable".
func TestChatProcessLimitStopsNewProcessesAtTheCap(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("the cap is set on a Mac only")
	}
	out, err := exec.Command("/bin/ps", "-U", strconv.Itoa(os.Getuid()), "-o", "pid=").Output()
	if err != nil {
		t.Fatal(err)
	}
	running := len(strings.Fields(string(out)))
	const room, tries = 5, 40
	got := runLimitHelper(t, config.RoleStandalone, strconv.Itoa(running+room), tries)
	helperLimit(t, got)
	if !strings.Contains(got, "refused=true") || strings.Contains(got, "started="+strconv.Itoa(tries)+"\n") {
		t.Fatalf("with room for about %d more processes, %d sleeps were not stopped at the cap:\n%s", room, tries, got)
	}
	time.Sleep(100 * time.Millisecond) // the helper's sleeps are gone with it
}

// Outside a Mac the agent leaves the limit alone: an own Linux machine's chat keeps its container's
// process limit, and Instant one chat per container. Workspace mode never sets it.
func TestChatProcessLimitIsNotSetOutsideAMac(t *testing.T) {
	want := ownLimit(t)
	roles := []string{config.RoleWorkspace}
	if runtime.GOOS != "darwin" {
		roles = append(roles, config.RoleStandalone)
	}
	for _, role := range roles {
		t.Run(role, func(t *testing.T) {
			if got := helperLimit(t, runLimitHelper(t, role, "300", 0)); got != want {
				t.Errorf("the %s agent changed the limit to %s; it was %s", role, got, want)
			}
		})
	}
}
