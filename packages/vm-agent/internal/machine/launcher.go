package machine

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
)

// launchSpec is one slot's agent process.
type launchSpec struct {
	WorkspaceID string
	Binary      string
	EnvFile     string // the agent's environment as KEY=value lines, readable only by the supervisor
	Dir         string // the slot's own directory, the only one it may write
}

// launcher confines and runs a slot. The rest of the package does not know how.
type launcher interface {
	// Inside is where a slot itself sees its own directory. It must not change when a chat goes on
	// in another slot: coding agents file their conversations under the path they work in.
	Inside(dir string) string
	// Start runs the slot's agent so that it outlives the supervisor, replacing what is left of an
	// earlier run, and returns the address on this machine where it answers.
	Start(ctx context.Context, spec launchSpec) (address string, err error)
	// Address returns where a running slot answers, or "" if it does not run. An error means that
	// this could not be found out, which is no reason to start the slot again.
	Address(ctx context.Context, workspaceID string) (string, error)
	// Stop ends every process of the slot and keeps its files. It is safe to repeat.
	Stop(ctx context.Context, workspaceID string) error
	// Remove ends every process of the slot and deletes what Start made outside the slot's
	// directory. It is safe to repeat.
	Remove(ctx context.Context, workspaceID string) error
	// RemoveAll does the same for every slot this machine ever had, and undoes host changes.
	RemoveAll(ctx context.Context) error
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
