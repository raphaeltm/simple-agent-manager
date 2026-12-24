package secretexec

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func localCommand(t *testing.T, args []string) *exec.Cmd {
	t.Helper()
	supervisor := SupervisorArgs(50 * time.Millisecond)
	cmd := exec.Command(supervisor[0], append(supervisor[1:], args...)...)
	cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + t.TempDir(), "LANG=C"}
	return cmd
}

func TestLiteralMultilineEnvAndLiveFiles(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "live"), []byte("uncommitted"), 0600); err != nil {
		t.Fatal(err)
	}
	secret := "synthetic\n'$(exit 99)'"
	cmd := localCommand(t, nil)
	cmd.Dir = dir
	result := Run(context.Background(), cmd, Input{Argv: []string{"sh", "-c", "test -f live && printf '%s' \"$SELECTED\"; printf '%s' \"$OTHER\" >&2"}, Env: map[string]string{"SELECTED": secret, "OTHER": "placeholder"}, Secrets: []string{secret}, OutputLimit: 1000, GracePeriod: time.Second})
	if result.ExitCode != 0 || result.Stdout != "[REDACTED]" || result.Stderr != "placeholder" || !result.Redacted {
		t.Fatalf("unexpected execution result: exit=%d stdoutBytes=%d stderrBytes=%d", result.ExitCode, len(result.Stdout), len(result.Stderr))
	}
}
func TestCancelWhileCreatingProcessGroup(t *testing.T) {
	// Delay setsid after reading a valid frame. The control pipe can close
	// while the child is runnable but has not established its process group.
	cmd := localCommand(t, nil)
	cmd.Dir = t.TempDir()
	for i, arg := range cmd.Args {
		if arg == SupervisorScript {
			cmd.Args[i] = strings.Replace(arg, "exec /usr/bin/setsid", "touch preparing; sleep 0.6; exec /usr/bin/setsid", 1)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	done := make(chan Result, 1)
	go func() {
		done <- Run(ctx, cmd, Input{Argv: []string{"touch", "started"}, GracePeriod: 50 * time.Millisecond})
	}()
	for {
		if _, err := os.Stat(filepath.Join(cmd.Dir, "preparing")); err == nil {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("never reached supervisor child")
		}
		time.Sleep(time.Millisecond)
	}
	cancel()
	result := <-done
	if _, err := os.Stat(filepath.Join(cmd.Dir, "started")); !os.IsNotExist(err) || result.ExitCode == 0 {
		t.Fatal("command began after cancellation")
	}
}

func TestTimeoutKillsChildren(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "child-survived")
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	result := Run(ctx, localCommand(t, nil), Input{Argv: []string{"sh", "-c", "(sleep 0.4; touch \"$MARKER\") & wait"}, Env: map[string]string{"MARKER": marker}, OutputLimit: 1000, GracePeriod: time.Second})
	if !result.TimedOut {
		t.Fatalf("unexpected execution result: exit=%d stdoutBytes=%d stderrBytes=%d", result.ExitCode, len(result.Stdout), len(result.Stderr))
	}
	time.Sleep(450 * time.Millisecond)
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("child survived timeout")
	}
}
func TestOutputBoundaryRedactionAndCap(t *testing.T) {
	secret := "synthetic-sentinel"
	w := NewRedactor([]string{secret}, 25)
	for _, part := range []string{"pre synthetic-", "sentinel post ", strings.Repeat("x", 100)} {
		_, _ = w.Write([]byte(part))
	}
	output, redacted, truncated := w.Finish()
	if strings.Contains(output, secret) || !strings.Contains(output, "[REDACTED]") || !redacted || !truncated || len(output) > 25 {
		t.Fatalf("%q %v %v", output, redacted, truncated)
	}
}

func TestLiteralArgvHasNoShellExpansion(t *testing.T) {
	literal := "$HOME; printf unsafe 'quoted'\nline"
	result := Run(context.Background(), localCommand(t, nil), Input{Argv: []string{"printf", "%s", literal}, OutputLimit: 1000, GracePeriod: time.Second})
	if result.ExitCode != 0 || result.Stdout != literal {
		t.Fatalf("literal argv failed: exit=%d stdoutBytes=%d", result.ExitCode, len(result.Stdout))
	}
}

func TestEmptyInjectionDoesNotPrintInheritedEnvironment(t *testing.T) {
	cmd := localCommand(t, nil)
	// Deliberately synthetic: never inherit the test runner's environment.
	cmd.Env = append(cmd.Env, "SYNTHETIC_EXPORT_CANARY=synthetic-export-regression")
	result := Run(context.Background(), cmd, Input{Argv: []string{"true"}, OutputLimit: 1000, GracePeriod: time.Second})
	if result.ExitCode != 0 || result.Stdout != "" || result.Stderr != "" {
		t.Fatalf("empty injection emitted output: exit=%d stdoutBytes=%d stderrBytes=%d", result.ExitCode, len(result.Stdout), len(result.Stderr))
	}
}
func TestCancellationKillsChildren(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "child-survived")
	ctx, cancel := context.WithCancel(context.Background())
	timer := time.AfterFunc(100*time.Millisecond, cancel)
	defer timer.Stop()
	defer cancel()
	result := Run(ctx, localCommand(t, nil), Input{Argv: []string{"sh", "-c", "(sleep 0.4; touch \"$MARKER\") & wait"}, Env: map[string]string{"MARKER": marker}, OutputLimit: 1000, GracePeriod: time.Second})
	if result.TimedOut || result.ExitCode == 0 {
		t.Fatalf("cancel failed: exit=%d timedOut=%v", result.ExitCode, result.TimedOut)
	}
	time.Sleep(450 * time.Millisecond)
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("child survived cancel")
	}
}

func TestExecutionUsesCurrentIdentityAndCwd(t *testing.T) {
	dir := t.TempDir()
	cmd := localCommand(t, nil)
	cmd.Dir = dir
	result := Run(context.Background(), cmd, Input{Argv: []string{"sh", "-c", "printf '%s:%s:%s' \"$(id -u)\" \"$(id -g)\" \"$PWD\""}, OutputLimit: 1000, GracePeriod: time.Second})
	expected := fmt.Sprintf("%d:%d:%s", os.Getuid(), os.Getgid(), dir)
	if result.ExitCode != 0 || result.Stdout != expected {
		t.Fatalf("identity/cwd mismatch: exit=%d stdoutBytes=%d", result.ExitCode, len(result.Stdout))
	}
}

func TestEnvironmentCannotClobberSupervisorState(t *testing.T) {
	names := []string{"count", "i", "key", "value", "argv", "child", "code", "watcher", "signal", "env_entries", "item", "apply_env"}
	env := map[string]string{}
	for _, name := range names {
		env[name] = "synthetic-" + name + "\n'$(exit 99)'"
	}
	// External printenv observes values literally, including the names used by the supervisor.
	argv := append([]string{"printenv"}, names...)
	result := Run(context.Background(), localCommand(t, nil), Input{Argv: argv, Env: env, OutputLimit: 10000, GracePeriod: time.Second})
	expected := []string{}
	for _, name := range names {
		expected = append(expected, env[name])
	}
	if result.ExitCode != 0 || result.Stdout != strings.Join(expected, "\n")+"\n" {
		t.Fatalf("environment collision: exit=%d stdoutBytes=%d stderrBytes=%d", result.ExitCode, len(result.Stdout), len(result.Stderr))
	}
}

func TestInheritedCommandSecretNeverReachesAJob(t *testing.T) {
	const show = `printf '%s' "${SAM_COMMAND_SECRET-unset}"`
	run := func(env map[string]string) Result {
		cmd := localCommand(t, nil)
		cmd.Env = append(cmd.Env, CommandSecretEnv+"=stale-synthetic")
		return Run(context.Background(), cmd, Input{Argv: []string{"sh", "-c", show}, Env: env, OutputLimit: 100})
	}
	if got := run(nil); got.ExitCode != 0 || got.Stdout != "unset" {
		t.Fatalf("inherited value reached the job: exit=%d bytes=%d", got.ExitCode, len(got.Stdout))
	}
	if got := run(map[string]string{CommandSecretEnv: "assigned"}); got.Stdout != "assigned" {
		t.Fatalf("framed value lost: exit=%d bytes=%d", got.ExitCode, len(got.Stdout))
	}
}

func TestZeroOutputLimitKeepsNothing(t *testing.T) {
	result := Run(context.Background(), localCommand(t, nil), Input{Argv: []string{"sh", "-c", "printf private; printf private >&2; exit 7"}})
	if result.ExitCode != 7 || result.Stdout != "" || result.Stderr != "" {
		t.Fatalf("kept output: exit=%d bytes=%d", result.ExitCode, len(result.Stdout)+len(result.Stderr))
	}
}

func TestTailOutputRedactsAcrossTheCut(t *testing.T) {
	const secret = "synthetic-value-that-is-longer-than-the-limit"
	result := Run(context.Background(), localCommand(t, nil), Input{Argv: []string{"printf", "start " + secret + " end"}, Secrets: []string{secret}, OutputLimit: 20, TailOutput: true})
	if result.Stdout != "start [REDACTED] end"[len("start [REDACTED] end")-20:] || !result.Redacted {
		t.Fatalf("tail=%q redacted=%v", result.Stdout, result.Redacted)
	}
}

func TestBoundedTailOutput(t *testing.T) {
	result := Run(context.Background(), localCommand(t, nil), Input{Argv: []string{"printf", "1234567890end"}, OutputLimit: 5, TailOutput: true})
	if result.ExitCode != 0 || result.Stdout != "90end" || !result.Truncated {
		t.Fatalf("tail=%q truncated=%v", result.Stdout, result.Truncated)
	}
}

func TestCancelledBeforeLaunchCannotExecute(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "executed")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	result := Run(ctx, localCommand(t, nil), Input{Argv: []string{"touch", marker}, OutputLimit: 100})
	if result.ExitCode == 0 {
		t.Fatal("cancelled command succeeded")
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("cancelled command executed")
	}
}

func TestRunDoesNotWaitForALeftoverProcess(t *testing.T) {
	args := SupervisorArgs(DefaultGracePeriod)
	started := time.Now()
	result := Run(context.Background(), exec.Command(args[0], args[1:]...), Input{
		Argv: []string{"sh", "-c", "printf done; setsid sleep 20 & sleep 0.3"}, OutputLimit: 100, TransportGracePeriod: 200 * time.Millisecond,
	})
	if result.ExitCode != 0 || result.Stdout != "done" || time.Since(started) > 5*time.Second {
		t.Fatalf("exit=%d stdout=%q after %s", result.ExitCode, result.Stdout, time.Since(started))
	}
}

func TestShortLinesOfASecretStayReadable(t *testing.T) {
	out := NewRedactor([]string{"apiVersion: v1\n{\n\"key\": \"synthetic-value\"\n}"}, 100)
	_, _ = out.Write([]byte("{ ok } apiVersion: v1 \"key\": \"synthetic-value\""))
	if got, redacted, _ := out.Finish(); got != "{ ok } apiVersion: v1 [REDACTED]" || !redacted {
		t.Fatalf("output %q", got)
	}
}
