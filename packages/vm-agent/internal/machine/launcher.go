package machine

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os/exec"
	"runtime"
	"strings"

	"github.com/workspace/vm-agent/internal/samtools"
)

// launchSpec is one slot's agent process.
type launchSpec struct {
	WorkspaceID string
	Binary      string
	EnvFile     string // the agent's environment as KEY=value lines, readable only by the supervisor
	Dir         string // the slot's own directory, the only one it may write
	// FirstID is the first user id of the chat's own block, or 0 if the chat has none (chat_docker.go).
	FirstID int
	// Network, when set, runs once the slot's network namespace exists and before the slot's agent
	// runs anything in it, and returns what closes what it opened there; a start that fails after it
	// calls that. Launchers whose slots share the machine's network never call it.
	Network func(ns samtools.ContainerNamespace) (closeNetwork func())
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
	// Prepare makes a slot's directory if it is not there yet, and says how the slot will see it. It
	// stops when ctx ends, such as when the workspace is deleted while it starts.
	Prepare(ctx context.Context, dir string) (place, error)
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
	// Namespace returns where the slot's SAM tools listeners go: the network namespace of the slot's
	// running container, which only that slot's processes share, or (a Mac) the machine's own
	// loopback, named by the slot's account, whose ports the packet filter keeps for that account.
	Namespace(ctx context.Context, workspaceID string) (samtools.ContainerNamespace, error)
	// SamToolsPorts are the only ports the slot's SAM tools listeners may have, or nil for any port
	// of its own network. Root holds them for as long as the slot exists (portBlock).
	SamToolsPorts(workspaceID string) ([]int, error)
	// SamToolsNeedsStandIn says whether a caller of the slot's SAM tools listeners must also present
	// the chat's stand-in: true where the listeners sit on an address other accounts' processes can
	// reach too (a Mac's loopback, where only the packet filter keeps them to the slot). Where the
	// slot's own network namespace holds them, the namespace alone decides.
	SamToolsNeedsStandIn() bool
	// CarriesAIRoute says whether the machine service carries a chat's AI calls and Codex sign-in
	// renewal on the chat's SAM tools listener, adding the workspace credential it keeps for the
	// slot, so the coding agent never holds that credential as its AI key. It is a separate answer
	// from SamToolsNeedsStandIn, which decides who may reach a listener, not what it carries.
	CarriesAIRoute() bool
	// SamToolsProbes are the ports root holds for GuardSamTools's test connections, or nil where a
	// namespace keeps listeners to their slot.
	SamToolsProbes() []int
	// GuardSamTools says whether what keeps a slot's listeners to the slot is in force, testing at
	// probe (one of SamToolsProbes that root holds, or 0 if it holds none). Nil where a namespace does it.
	GuardSamTools(ctx context.Context, probe int) error
	// RemoveAll does the same for every slot this machine ever had, and undoes host changes.
	RemoveAll(ctx context.Context) error
	// ShieldsSecret says whether a slot this launcher starts keeps its secret from the chat's own
	// processes. The broker passes on an SAM MCP token renewal only for such a slot.
	ShieldsSecret() bool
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
