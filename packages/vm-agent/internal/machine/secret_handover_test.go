package machine

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

const handOverHelperEnv = "SAM_SECRET_HANDOVER_HELPER"

// TestSecretHandOverHelper is a chat's agent: it loads its configuration the way the agent does,
// says what it got, and waits until the test has looked at it from outside.
func TestSecretHandOverHelper(t *testing.T) {
	if os.Getenv(handOverHelperEnv) != "1" {
		t.Skip("helper process only")
	}
	cfg, err := config.Load()
	if err != nil {
		fmt.Printf("error=%v\n", err)
		os.Exit(1)
	}
	sum := sha256.Sum256([]byte(cfg.CallbackToken))
	_, inEnv := os.LookupEnv("CALLBACK_TOKEN")
	fmt.Printf("token_sha=%s env_token=%t\n", hex.EncodeToString(sum[:4]), inEnv)
	_, _ = bufio.NewReader(os.Stdin).ReadString('\n')
	os.Exit(0)
}

// slotSettings is the part of a slot's settings file the agent needs to start, as the supervisor
// writes it (slotManager.environment).
func slotSettings(secret string) []string {
	return []string{
		"NODE_ROLE=standalone", "WORKSPACE_ID=ws-handover", "CONTROL_PLANE_URL=http://127.0.0.1:1/slots/ws-handover",
		"CALLBACK_TOKEN=" + secret, "CONTAINER_MODE=false", "PATH=/usr/bin:/bin",
	}
}

// startAgent starts the helper the way the Mac launcher's Start does (agentCommand), or, for the
// control, as that launcher did before the hand-over. Only the switch to the chat's user is left
// out, which needs root; the agent binary is a script that runs this test's helper.
func startAgent(t *testing.T, secret string, handOver bool) (*exec.Cmd, string) {
	t.Helper()
	agent := filepath.Join(t.TempDir(), "vm-agent")
	script := "#!/bin/sh\nexec '" + os.Args[0] + "' '-test.run=^TestSecretHandOverHelper$'\n"
	if err := os.WriteFile(agent, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	env := append(slotSettings(secret), handOverHelperEnv+"=1")
	var cmd *exec.Cmd
	if handOver {
		const number = 7
		launched, read, err := accountLauncher{}.agentCommand(number, t.TempDir(), agent, []byte(strings.Join(env, "\n")+"\n"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			// startHandedOver closed the service's end: the agent holds the only one.
			if err := read.Close(); !errors.Is(err, os.ErrClosed) {
				t.Errorf("the service kept its end of the secret's pipe open: %v", err)
			}
		})
		if c := launched.SysProcAttr.Credential; c == nil || c.Uid != uint32(firstUserID+number) {
			t.Fatalf("the agent would not run as the chat's user: %+v", c)
		}
		launched.SysProcAttr.Credential = nil
		cmd = launched
	} else {
		cmd = exec.Command("/bin/sh", "-c", agentWrapper, agent)
		cmd.Env = env
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	start := cmd.Start
	if handOver {
		start = func() error { return startHandedOver(cmd, cmd.ExtraFiles[0]) }
	}
	if err := start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = stdin.Close(); _ = cmd.Wait() })
	line, err := bufio.NewReader(out).ReadString('\n')
	if err != nil {
		t.Fatalf("agent said nothing: %v", err)
	}
	return cmd, strings.TrimSpace(line)
}

// startEnvironment is what another process of the chat's user reads of the agent: the environment
// the kernel recorded when the agent started, which the agent cannot rewrite.
func startEnvironment(t *testing.T, pid int) string {
	t.Helper()
	if runtime.GOOS != "linux" {
		// macOS: `ps eww`, which TestAccountsOnARealMac checks as the chat's own user.
		t.Skip("reads /proc; the Mac check is TestAccountsOnARealMac")
	}
	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/environ")
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

const handOverSecretValue = "slot-secret-for-the-hand-over-test"

func TestTheSlotSecretReachesTheAgentOutsideItsEnvironment(t *testing.T) {
	cmd, said := startAgent(t, handOverSecretValue, true)
	sum := sha256.Sum256([]byte(handOverSecretValue))
	// The agent has its secret, and nothing named it in its environment. That the descriptor is
	// closed once read is TestLoadCallbackTokenFromFD's.
	want := "token_sha=" + hex.EncodeToString(sum[:4]) + " env_token=false"
	if said != want {
		t.Fatalf("agent said %q, want %q", said, want)
	}
	env := startEnvironment(t, cmd.Process.Pid)
	if strings.Contains(env, handOverSecretValue) {
		t.Fatal("the slot secret is in the agent's start environment")
	}
	// Liveness: this is the agent's environment, with the settings that are not secret.
	if !strings.Contains(env, "WORKSPACE_ID=ws-handover") || !strings.Contains(env, config.EnvCallbackTokenFD+"=3") {
		t.Fatalf("start environment lacks the agent's settings: %q", env)
	}
}

// The control: started as before the hand-over, the same look from outside finds the secret, so
// the check above can see what it guards against.
func TestTheStartEnvironmentShowsASecretPassedInIt(t *testing.T) {
	cmd, said := startAgent(t, handOverSecretValue, false)
	if !strings.Contains(said, "env_token=true") {
		t.Fatalf("agent said %q, want the token from its environment", said)
	}
	if !strings.Contains(startEnvironment(t, cmd.Process.Pid), handOverSecretValue) {
		t.Fatal("the start environment does not show a secret passed in it")
	}
}

func TestHandOverSecretRefusesSettingsWithoutOne(t *testing.T) {
	for _, env := range [][]string{
		{"WORKSPACE_ID=ws"},
		{"WORKSPACE_ID=ws", "CALLBACK_TOKEN="},
	} {
		if read, err := handOverSecret(exec.Command("/bin/true"), env); err == nil {
			_ = read.Close()
			t.Fatalf("handed over settings %q without a secret", env)
		}
	}
}

// No other way to the secret survives into the agent's settings, so only the pipe says where it is.
func TestHandOverSecretDropsOtherSecretSources(t *testing.T) {
	cmd := exec.Command("/bin/true")
	read, err := handOverSecret(cmd, []string{"CALLBACK_TOKEN=s", "CALLBACK_TOKEN_FILE=/x", config.EnvCallbackTokenFD + "=9", "HOME=/h"})
	if err != nil {
		t.Fatal(err)
	}
	defer read.Close()
	if want := []string{"HOME=/h", config.EnvCallbackTokenFD + "=3"}; !slices.Equal(cmd.Env, want) {
		t.Fatalf("Env = %q, want %q", cmd.Env, want)
	}
	if len(cmd.ExtraFiles) != 1 || cmd.ExtraFiles[0] != read {
		t.Fatalf("ExtraFiles = %v, want the pipe as descriptor 3", cmd.ExtraFiles)
	}
}

// A Mac slot is never reported shielded: SAM does not renew a Mac chat's MCP token
// (idea 01MAW0S18AH1DVTBHE8R17RNNT), and the broker sends the marker only for a shielded slot.
func TestAMacSlotIsNotShielded(t *testing.T) {
	if (accountLauncher{}).ShieldsSecret() {
		t.Fatal("the Mac launcher reports its slots shielded")
	}
}
