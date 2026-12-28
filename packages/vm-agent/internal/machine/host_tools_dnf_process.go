package machine

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"slices"
	"strings"
	"sync"
)

const dnfConfirmationPrompt = "Is this ok [y/N]: "
const dnfPlanMaxBytes = 1024 * 1024 // Security bound on an unconfirmed package-manager response.

// runConfirmedDNF never constructs arguments from output. It answers one native transaction
// confirmation, after checking the complete plan. This closes the check/solve/install race:
// dnf installs the transaction it just showed, rather than solving again after our check.
func runConfirmedDNF(ctx context.Context, args []string, check func(string) error) error {
	cmd := exec.Command("/usr/bin/dnf5", args...)
	cmd.WaitDelay = toolOutputWait
	cmd.Env = []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin", "HOME=/root", "LC_ALL=C"}
	return runDNFCommand(ctx, cmd, !slices.Contains(args, "--downloadonly"), check)
}

func runDNFCommand(ctx context.Context, cmd *exec.Cmd, installing bool, check func(string) error) error {
	input, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	defer input.Close()
	// io.Writer cannot accept a context parameter. Give this command-scoped writer
	// only the cancellation check it needs; it never starts work with that context.
	gate := &dnfConfirmation{preparationError: ctx.Err, input: input, check: check}
	// Identical writers give stdout/stderr one shared OS pipe in os/exec. The stdout table
	// must be consumed before the stderr prompt, even when either is split across writes.
	cmd.Stdout, cmd.Stderr = gate, gate
	if err := cmd.Start(); err != nil {
		return err
	}
	stop := context.AfterFunc(ctx, func() {
		gate.mu.Lock()
		defer gate.mu.Unlock()
		if !gate.approved || !installing {
			_ = cmd.Process.Kill()
		}
	})
	defer stop()
	err = cmd.Wait()
	// This only closes inherited output pipes after dnf itself has exited. It never
	// imposes a time limit on package installation.
	if errors.Is(err, exec.ErrWaitDelay) {
		err = nil
	}
	return gate.result(err)
}

func (g *dnfConfirmation) result(err error) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.err != nil {
		return g.err
	}
	if err != nil {
		if refusal := dnfExcludedPackages(g.text.String()); len(refusal) > 0 {
			return dnfRefusal{failedUpdate(problemHeld, refusal...)}
		}
		if strings.Contains(g.text.String(), "Failed to resolve the transaction:") {
			return dnfRefusal{failedUpdate(problemPackageManager)}
		}
		return fmt.Errorf("dnf transaction failed: %w", err)
	}
	if !g.approved {
		if !strings.HasSuffix(strings.TrimSpace(g.text.String()), "Nothing to do.") {
			return fmt.Errorf("dnf exited without a recognized transaction confirmation")
		}
		return g.check(g.text.String())
	}
	return nil
}

type dnfConfirmation struct {
	mu                 sync.Mutex
	preparationError   func() error
	input              io.WriteCloser
	check              func(string) error
	text               strings.Builder
	approved, answered bool
	err                error
}

func (g *dnfConfirmation) Write(data []byte) (int, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.answered {
		return len(data), nil
	}
	if g.text.Len()+len(data) > dnfPlanMaxBytes {
		g.err = fmt.Errorf("dnf plan exceeded its response budget")
		g.answered = true
		_ = g.input.Close()
		return len(data), nil
	}
	g.text.Write(data)
	before, _, found := strings.Cut(g.text.String(), dnfConfirmationPrompt)
	if !found {
		return len(data), nil
	}
	g.answered = true
	g.err = g.preparationError()
	if g.err == nil {
		g.err = g.check(before)
	}
	if g.err == nil {
		g.err = g.preparationError()
	}
	if g.err == nil {
		// Cancellation may kill a preparation, but never a confirmed installation. This
		// transition and the cancellation callback share the same mutex.
		g.approved = true
		_, g.err = io.WriteString(g.input, "y\n")
	}
	// EOF refuses any later key-import or unexpected prompt. No blanket --yes is used.
	_ = g.input.Close()
	return len(data), nil
}
