package machine

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os/exec"
	"runtime"
	"strings"
)

// launchSpec is one slot's agent process.
type launchSpec struct {
	WorkspaceID string
	Binary      string
	EnvFile     string // the agent's environment as KEY=value lines, readable only by the supervisor
	Dir         string // the slot's own directory, the only one it may write
}

// place is a slot as the slot itself sees it.
type place struct {
	// Dir is where its directory is. It must not change when a chat goes on in another slot: coding
	// agents file their conversations, and compilers their results, under the path they work in.
	Dir string
	// UserID is who it runs as, and who its files belong to.
	UserID int
	Ports  slotPorts
	// Path are the directories with programs that only this kind of slot has.
	Path []string
	// Env is what only this kind of slot is told.
	Env []string
}

// launcher confines and runs a slot. The rest of the package does not know how.
type launcher interface {
	// Tools puts in place what every slot needs to start. It is quick when nothing changed.
	Tools(ctx context.Context) error
	// Warm installs the shared coding agents. That runs their authors' scripts, so it is confined.
	Warm(ctx context.Context, controlPlaneURL string) error
	// Prepare makes a slot's directory if it is not there yet, and says how the slot will see it.
	Prepare(dir string) (place, error)
	// Start runs the slot's agent so that it outlives the supervisor, replacing what is left of an
	// earlier run, and returns the address on this machine where it answers.
	Start(ctx context.Context, spec launchSpec) (address string, err error)
	// Address returns where a running slot answers, or "" if it does not run. An error means that
	// this could not be found out, which is no reason to start the slot again.
	Address(ctx context.Context, workspaceID string) (string, error)
	// Dial connects to such an address, and to nothing but the slot that has it.
	Dial(ctx context.Context, address string) (net.Conn, error)
	// Usage measures the containers or processes that a running slot consists of right now.
	Usage(ctx context.Context, workspaceID string) ([]usedPart, error)
	// Stop ends every process of the slot and keeps its files. It is safe to repeat.
	Stop(ctx context.Context, workspaceID string) error
	// Remove ends every process of the slot and deletes what Start made outside the slot's
	// directory. It is safe to repeat.
	Remove(ctx context.Context, workspaceID string) error
	// RemoveAll does the same for every slot this machine ever had, and undoes host changes.
	RemoveAll(ctx context.Context) error
	// ShieldsSecret says whether an agent this launcher starts from binary keeps the slot secret
	// from the chat's own processes. Each start asks before it launches; the broker passes on an SAM
	// MCP token renewal only for a slot whose every start was shielded (Slot.SecretShielded).
	ShieldsSecret(ctx context.Context, binary string) bool
}

// newLauncher returns this machine's launcher, or why the machine cannot run slots.
func newLauncher(ctx context.Context, layout Layout) (launcher, error) {
	switch runtime.GOOS {
	case "linux":
		return newContainerLauncher(ctx, layout)
	case "darwin":
		return newAccountLauncher(ctx, layout)
	}
	return nil, fmt.Errorf("this version of SAM cannot use a %s machine", runtime.GOOS)
}

func command(ctx context.Context, name string, args ...string) error {
	_, err := output(ctx, name, args...)
	return err
}

func output(ctx context.Context, name string, args ...string) (string, error) {
	out, err := exec.CommandContext(ctx, name, args...).Output()
	if err != nil {
		var ended *exec.ExitError
		if errors.As(err, &ended) {
			return "", fmt.Errorf("%s: %w: %s", name, err, strings.TrimSpace(string(ended.Stderr)))
		}
		return "", fmt.Errorf("%s: %w", name, err)
	}
	return strings.TrimSpace(string(out)), nil
}
