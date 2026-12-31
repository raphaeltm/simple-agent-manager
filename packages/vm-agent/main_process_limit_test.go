package main

import (
	"errors"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"

	"github.com/workspace/vm-agent/internal/childenv"
	"github.com/workspace/vm-agent/internal/config"
)

// TestChatProcessLimitHelper is the agent's start in its own process: lowering a limit cannot be undone.
// It loads the configuration as main does and prints the limit it then has (own=), and on a Mac the
// limit a shell it starts reads back (child=). An unsigned test binary on a Mac is refused by the
// hardened-runtime check, which comes after the limit, so the limit is still printed then.
// SAM_LIMIT_HELPER_SPAWN: then start up to that many sleeps and report how many started.
// SAM_LIMIT_HELPER_RECORD: print what the agent passed to the setter (called=).
// SAM_LIMIT_HELPER_FAIL: the setter fails, as if macOS refused the call.
func TestChatProcessLimitHelper(t *testing.T) {
	if os.Getenv("SAM_LIMIT_HELPER") == "" {
		t.Skip("helper process only")
	}
	spawn, _ := strconv.Atoi(os.Getenv("SAM_LIMIT_HELPER_SPAWN"))
	record, fail := os.Getenv("SAM_LIMIT_HELPER_RECORD") != "", os.Getenv("SAM_LIMIT_HELPER_FAIL") != ""
	limitProcesses = func(raw string) (uint64, string, error) {
		if record {
			os.Stdout.WriteString("called=" + raw + "\n")
		}
		if fail {
			return 0, "", syscall.EPERM
		}
		return childenv.LimitChatProcesses(raw)
	}
	if _, err := loadAgentConfig(); err != nil {
		os.Stdout.WriteString("start_error=" + err.Error() + "\n")
		if !strings.Contains(err.Error(), "without the hardened runtime") {
			return
		}
	}
	var own unix.Rlimit
	if err := unix.Getrlimit(unix.RLIMIT_NPROC, &own); err != nil {
		t.Fatal(err)
	}
	os.Stdout.WriteString("own=" + strconv.FormatUint(uint64(own.Cur), 10) + "/" + strconv.FormatUint(uint64(own.Max), 10) + "\n")
	if runtime.GOOS == "darwin" {
		out, err := exec.Command("/bin/sh", "-c", "echo $(ulimit -u)/$(ulimit -Hu)").Output()
		if err != nil {
			os.Stdout.WriteString("child=error " + err.Error() + "\n")
		} else {
			os.Stdout.WriteString("child=" + strings.TrimSpace(string(out)) + "\n")
		}
	}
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

func runLimitHelper(t *testing.T, role, value string, spawn int, extra ...string) string {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestChatProcessLimitHelper$", "-test.v")
	cmd.Env = append(os.Environ(),
		"SAM_LIMIT_HELPER=1",
		"SAM_LIMIT_HELPER_SPAWN="+strconv.Itoa(spawn),
		"NODE_ROLE="+role,
		"NODE_ID=node-test",
		"CONTROL_PLANE_URL=https://api.example.com",
		"CALLBACK_TOKEN=fake-node-credential-for-limit-tests",
		childenv.ChatProcessLimitEnv+"="+value,
	)
	cmd.Env = append(cmd.Env, extra...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("helper failed: %v\n%s", err, out)
	}
	return string(out)
}

var limitLine = regexp.MustCompile(`(?m)^own=(\d+)/(\d+)$`)

// helperLimit is the limit the helper had after the start, as "cur/max".
func helperLimit(t *testing.T, out string) string {
	t.Helper()
	m := limitLine.FindStringSubmatch(out)
	if m == nil {
		t.Fatalf("the helper printed no limit:\n%s", out)
	}
	return m[1] + "/" + m[2]
}

func ownLimit(t *testing.T) unix.Rlimit {
	t.Helper()
	var own unix.Rlimit
	if err := unix.Getrlimit(unix.RLIMIT_NPROC, &own); err != nil {
		t.Fatal(err)
	}
	return own
}

func pair(n uint64) string { return strconv.FormatUint(n, 10) + "/" + strconv.FormatUint(n, 10) }

// On a Mac a chat's agent caps its user's processes before it starts anything, at the default when the
// setting is missing or bad; the setting can lower or raise the cap up to what the account may have.
func TestChatProcessLimitThroughAgentStart(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("the cap is set on a Mac only; TestChatProcessLimitIsNotSetOutsideAMac covers the rest")
	}
	out, err := exec.Command("/usr/sbin/sysctl", "-n", "kern.maxprocperuid").Output()
	if err != nil {
		t.Fatal(err)
	}
	ceiling, err := strconv.ParseUint(strings.TrimSpace(string(out)), 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	ceiling = min(ceiling, uint64(ownLimit(t).Max))
	for _, tc := range []struct {
		value string
		want  uint64
	}{
		// Every expectation is lowered to the ceiling, as the setter does, so a Mac whose accounts may
		// have fewer than 1024 processes checks the same rule.
		{"", min(1024, ceiling)}, {"300", min(300, ceiling)}, {"2000", min(2000, ceiling)}, {"0", min(1024, ceiling)},
		{"-5", min(1024, ceiling)}, {"lots", min(1024, ceiling)}, {"99999999", ceiling},
	} {
		t.Run("value="+tc.value, func(t *testing.T) {
			got := runLimitHelper(t, config.RoleStandalone, tc.value, 0)
			if limit := helperLimit(t, got); limit != pair(tc.want) {
				t.Errorf("%s=%q: the chat got %s, want %s", childenv.ChatProcessLimitEnv, tc.value, limit, pair(tc.want))
			}
			// What the agent starts reads back the same limit (a chat with only 300 may have no room left
			// to start the shell).
			if tc.value != "300" && !strings.Contains(got, "child="+pair(tc.want)+"\n") {
				t.Errorf("a shell the agent started did not read back %s:\n%s", pair(tc.want), got)
			}
		})
	}
}

// The cap stops new processes: a chat at its cap is refused a new one with "resource temporarily
// unavailable", after starting those it had room for.
func TestChatProcessLimitStopsNewProcessesAtTheCap(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("the cap is set on a Mac only")
	}
	out, err := exec.Command("/bin/ps", "-U", strconv.Itoa(os.Getuid()), "-o", "pid=").Output()
	if err != nil {
		t.Fatal(err)
	}
	running := len(strings.Fields(string(out)))
	const room, tries = 10, 40
	got := runLimitHelper(t, config.RoleStandalone, strconv.Itoa(running+room), tries)
	helperLimit(t, got)
	m := regexp.MustCompile(`(?m)^started=(\d+)$`).FindStringSubmatch(got)
	if m == nil || !strings.Contains(got, "refused=true") {
		t.Fatalf("with room for about %d more processes, %d sleeps were not stopped at the cap:\n%s", room, tries, got)
	}
	if n, _ := strconv.Atoi(m[1]); n < 1 || n >= tries {
		t.Fatalf("%d of %d sleeps started, want some and not all:\n%s", n, tries, got)
	}
	refusal := regexp.MustCompile(`(?m)^refused=true (.*)$`).FindStringSubmatch(got)
	t.Logf("account had %d processes, limit %d; %s of %d sleeps started, then: %s", running, running+room, m[1], tries, refusal[1])
}

// The agent hands the configured value to the setter in standalone mode, and never calls it in
// workspace mode. This runs everywhere; on Linux the setter itself does nothing.
func TestTheConfiguredLimitReachesTheAgentsSetter(t *testing.T) {
	if got := runLimitHelper(t, config.RoleStandalone, "300", 0, "SAM_LIMIT_HELPER_RECORD=1"); !strings.Contains(got, "called=300\n") {
		t.Fatalf("the standalone agent did not pass the setting on:\n%s", got)
	}
	got := runLimitHelper(t, config.RoleWorkspace, "300", 0, "SAM_LIMIT_HELPER_RECORD=1")
	if strings.Contains(got, "called=") {
		t.Fatalf("the workspace agent set a chat's limit:\n%s", got)
	}
	helperLimit(t, got) // it started
}

// Outside a Mac the agent leaves the limit alone: an own Linux machine's chat keeps its containers'
// limits, and Instant runs one chat per container. Workspace mode never sets it.
func TestChatProcessLimitIsNotSetOutsideAMac(t *testing.T) {
	own := ownLimit(t)
	want := strconv.FormatUint(uint64(own.Cur), 10) + "/" + strconv.FormatUint(uint64(own.Max), 10)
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

// A chat whose limit cannot be set does not start, and says why under its own name, which the machine
// service takes as the chat's start error (machine.TestARefusedProcessLimitIsTheChatsStartError).
func TestAChatWhoseProcessLimitCannotBeSetDoesNotStart(t *testing.T) {
	got := runLimitHelper(t, config.RoleStandalone, "", 0, "SAM_LIMIT_HELPER_FAIL=1")
	want := "start_error=refusing to start: the chat's process limit is not in place: operation not permitted\n"
	if !strings.Contains(got, want) || limitLine.MatchString(got) {
		t.Fatalf("helper output lacks %q, or the agent went on:\n%s", want, got)
	}
	// Control: the same start with a limit that can be set goes on.
	if got := runLimitHelper(t, config.RoleStandalone, "", 0); strings.Contains(got, "process limit is not in place") || !limitLine.MatchString(got) {
		t.Fatalf("the start without the failure did not go on:\n%s", got)
	}
}
