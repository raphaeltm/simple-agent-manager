package machine

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

type confirmationInput struct {
	strings.Builder
	closed bool
}

func (b *confirmationInput) Close() error { b.closed = true; return nil }

func TestDNFConfirmationChecksEveryByteBeforeAnswering(t *testing.T) {
	for _, refused := range []bool{false, true} {
		t.Run(fmt.Sprintf("refused=%t", refused), func(t *testing.T) {
			checkDNFConfirmationBytes(t, refused)
		})
	}
}

func checkDNFConfirmationBytes(t *testing.T, refused bool) {
	t.Helper()
	input := &confirmationInput{}
	checked := false
	gate := &dnfConfirmation{preparationError: t.Context().Err, input: input, check: func(text string) error {
		checked = true
		if input.Len() != 0 {
			t.Fatal("answered before checking plan")
		}
		if _, _, err := readDNFPlan(text); err != nil {
			t.Fatal(err)
		}
		if refused {
			return dnfRefusal{failedUpdate(problemOtherPackages, "bash")}
		}
		return nil
	}}
	text := dnfFixture(t, "dnf5-fedora43-upgrade") + "\nThe operation will only download packages for the transaction.\n" + dnfConfirmationPrompt
	for i := range len(text) {
		if _, err := gate.Write([]byte{text[i]}); err != nil {
			t.Fatal(err)
		}
	}
	if !checked || !input.closed || gate.approved == refused {
		t.Fatalf("checked=%v closed=%v approved=%v", checked, input.closed, gate.approved)
	}
	want := "y\n"
	if refused {
		want = ""
	}
	if input.String() != want {
		t.Fatalf("answer=%q", input.String())
	}
	gate.Write([]byte(dnfConfirmationPrompt))
	if input.String() != want {
		t.Fatal("answered a second prompt")
	}
}

func TestDNFConfirmationRefusesCancellationAndLargeOutput(t *testing.T) {
	for _, mode := range []string{"cancelled", "cancel-during-check", "too-large"} {
		t.Run(mode, func(t *testing.T) {
			checkDNFConfirmationRefusal(t, mode)
		})
	}
}

func checkDNFConfirmationRefusal(t *testing.T, mode string) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	input := &confirmationInput{}
	checked := false
	gate := &dnfConfirmation{preparationError: ctx.Err, input: input, check: func(string) error {
		checked = true
		if mode == "cancel-during-check" {
			cancel()
		}
		return nil
	}}
	text := dnfFixture(t, "dnf5-fedora43-upgrade") + dnfConfirmationPrompt
	if mode == "cancelled" {
		cancel()
	}
	if mode == "too-large" {
		text = strings.Repeat("x", dnfPlanMaxBytes+1)
	}
	gate.Write([]byte(text))
	if gate.approved || gate.err == nil || input.Len() != 0 || !input.closed {
		t.Fatal("unsafe confirmation accepted")
	}
	if checked != (mode == "cancel-during-check") {
		t.Fatalf("validation ran after cancellation or oversized output: checked=%v", checked)
	}
}

// Re-exec the Go test binary as a harmless interactive package manager. These tests use
// real pipes/process cancellation, so they can observe a process killed after confirmation.
func TestDNFProcessHelper(t *testing.T) {
	if os.Getenv("SAM_DNF_HELPER") != "1" {
		return
	}
	mode := os.Getenv("SAM_DNF_HELPER_MODE")
	if mode == "inherited-pipe" {
		time.Sleep(2 * time.Second)
		os.Exit(0)
	}
	if mode == "current" {
		fmt.Println("Nothing to do.")
		os.Exit(0)
	}
	if mode == "unexpected-exit" {
		os.Exit(0)
	}
	if mode == "excluded" {
		fmt.Fprintln(os.Stderr, "Failed to resolve the transaction:\nArgument 'moby-engine' matches only excluded packages.")
		os.Exit(1)
	}
	fmt.Print(dnfFixture(t, "dnf5-fedora43-upgrade"))
	fmt.Fprint(os.Stderr, dnfConfirmationPrompt)
	answer, _ := bufio.NewReader(os.Stdin).ReadString('\n')
	if answer != "y\n" {
		os.Exit(1)
	}
	if mode == "hold-pipe" {
		child := exec.Command(os.Args[0], "-test.run=^TestDNFProcessHelper$")
		child.Env = append(os.Environ(), "SAM_DNF_HELPER_MODE=inherited-pipe")
		child.Stdout, child.Stderr = os.Stdout, os.Stderr
		if err := child.Start(); err != nil {
			os.Exit(4)
		}
	}
	if mode == "late-prompt" {
		fmt.Fprint(os.Stderr, dnfConfirmationPrompt)
		answer, _ = bufio.NewReader(os.Stdin).ReadString('\n')
		if answer != "" {
			os.Exit(2)
		}
	}
	if mode == "wait" {
		if err := os.WriteFile(os.Getenv("SAM_DNF_HELPER_READY"), []byte("ready"), 0600); err != nil {
			os.Exit(3)
		}
		time.Sleep(200 * time.Millisecond)
	}
	os.Exit(0)
}

func TestDNFProcessReportsOwnerExcludes(t *testing.T) {
	err := runDNFCommand(t.Context(), dnfHelper(t, "excluded"), false, func(string) error { t.Fatal("should not confirm excludes"); return nil })
	var refusal dnfRefusal
	if !errors.As(err, &refusal) || refusal.result.Problem != problemHeld || !slices.Equal(refusal.result.Packages, []string{"moby-engine"}) {
		t.Fatalf("%v", err)
	}
}

func TestDNFProcessDoesNotFailForInheritedOutput(t *testing.T) {
	cmd := dnfHelper(t, "hold-pipe")
	cmd.WaitDelay = time.Millisecond
	err := runDNFCommand(t.Context(), cmd, true, func(text string) error { _, _, err := readDNFPlan(text); return err })
	if err != nil {
		t.Fatalf("a successful transaction was failed by a leftover output pipe: %v", err)
	}
}

func dnfHelper(t *testing.T, mode string) *exec.Cmd {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestDNFProcessHelper$")
	cmd.Env = append(os.Environ(), "SAM_DNF_HELPER=1", "SAM_DNF_HELPER_MODE="+mode)
	return cmd
}

func TestDNFProcessAcceptsOnlyAValidatedPlan(t *testing.T) {
	for _, mode := range []string{"normal", "current", "unexpected-exit", "late-prompt", "refused"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			checks := 0
			err := runDNFCommand(ctx, dnfHelper(t, mode), true, func(text string) error {
				checks++
				if mode == "refused" {
					return dnfRefusal{failedUpdate(problemOtherPackages, "bash")}
				}
				_, _, err := readDNFPlan(text)
				return err
			})
			wantErr := slices.Contains([]string{"unexpected-exit", "refused"}, mode)
			if (err != nil) != wantErr {
				t.Fatalf("err=%v", err)
			}
			if mode != "unexpected-exit" && checks != 1 {
				t.Fatalf("checks=%d", checks)
			}
		})
	}
}

func TestDNFProcessCancellationProtectsOnlyInstallation(t *testing.T) {
	for _, installing := range []bool{false, true} {
		t.Run(fmt.Sprint(installing), func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			ready := filepath.Join(t.TempDir(), "ready")
			cmd := dnfHelper(t, "wait")
			cmd.Env = append(cmd.Env, "SAM_DNF_HELPER_READY="+ready)
			result := make(chan error, 1)
			go func() {
				result <- runDNFCommand(ctx, cmd, installing, func(text string) error { _, _, err := readDNFPlan(text); return err })
			}()
			deadline := time.After(5 * time.Second)
			for {
				if _, err := os.Stat(ready); err == nil {
					break
				}
				select {
				case err := <-result:
					t.Fatalf("exited before approval: %v", err)
				case <-deadline:
					t.Fatal("never confirmed")
				case <-time.After(time.Millisecond):
				}
			}
			cancel()
			select {
			case err := <-result:
				if (err == nil) != installing {
					t.Fatalf("installing=%v err=%v", installing, err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("process did not exit")
			}
		})
	}
}

func TestDNFProcessCancellationBeforeApproval(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	err := runDNFCommand(ctx, dnfHelper(t, "normal"), true, func(string) error { cancel(); return nil })
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("%v", err)
	}
}
