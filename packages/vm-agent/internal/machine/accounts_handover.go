package machine

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"

	"github.com/workspace/vm-agent/internal/config"
)

// ShieldsSecret: the slot secret never enters the chat agent's start environment, which macOS shows
// every process of the chat's user (`ps -E`): Start hands it over on a pipe the agent reads once and
// closes. The agent's memory is kept from the chat's user only by the hardened runtime, which the
// supervisor signs the agent with (signAgentWithHardenedRuntime), so each start checks that this
// holds for the binary it runs (agentMemoryProtected). TestAccountsOnARealMac measures what a
// process of the chat's user can read on a real Mac.
func (accountLauncher) ShieldsSecret(ctx context.Context, binary string) bool {
	if err := agentMemoryProtected(ctx, binary); err != nil {
		slog.Warn("machine: a chat's agent is not shielded from the chat's own processes; SAM will not renew its MCP token", "error", err)
		return false
	}
	return true
}

// agentWrapper starts a chat's agent with a umask that keeps what the chat makes in shared places,
// such as /tmp, its own. It passes the agent its arguments and descriptors unchanged.
const agentWrapper = `umask 077 && exec "$0" "$@"`

// secretFD is the descriptor a chat's agent reads its slot secret from: the first one after
// standard input, output and error, which is ExtraFiles[0].
const secretFD = 3

// agentCommand is how Start runs a chat's agent: as the chat's user, from dir, through
// agentWrapper, with the slot secret from the settings file handed over on a pipe rather than in
// its environment. It returns the agent's end of the pipe, which the caller closes once the agent
// has started.
func (a accountLauncher) agentCommand(number int, dir, binary string, settings []byte) (*exec.Cmd, *os.File, error) {
	cmd := a.as(number, "/bin/sh", "-c", agentWrapper, binary)
	cmd.Dir = dir
	secret, err := handOverSecret(cmd, strings.Split(strings.TrimSpace(string(settings)), "\n"))
	if err != nil {
		return nil, nil, err
	}
	return cmd, secret, nil
}

// handOverSecret moves the slot secret out of the agent's environment and onto a pipe. It returns
// the agent's end, which the caller closes once the agent has started. The secret is far shorter
// than a pipe's buffer, so writing it before the agent reads does not block.
func handOverSecret(cmd *exec.Cmd, env []string) (*os.File, error) {
	secret := ""
	kept := make([]string, 0, len(env)+1)
	for _, entry := range env {
		name, value, _ := strings.Cut(entry, "=")
		switch name {
		case "CALLBACK_TOKEN":
			secret = value
		case config.EnvCallbackTokenFD, "CALLBACK_TOKEN_FILE":
			// Only this hand-over says where the secret is.
		default:
			kept = append(kept, entry)
		}
	}
	if secret == "" {
		return nil, errors.New("the workspace settings carry no slot secret")
	}
	read, write, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	_, err = write.WriteString(secret)
	if err = errors.Join(err, write.Close()); err != nil {
		return nil, errors.Join(err, read.Close())
	}
	cmd.Env = append(kept, config.EnvCallbackTokenFD+"="+strconv.Itoa(secretFD))
	cmd.ExtraFiles = []*os.File{read}
	return read, nil
}

// as is a command that runs as a chat's user. It is not bound to a context: a slot must outlive the
// call that started it, and the supervisor.
func (accountLauncher) as(number int, name string, args ...string) *exec.Cmd {
	cmd := exec.Command(name, args...)
	id := uint32(firstUserID + number)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Credential: &syscall.Credential{Uid: id, Gid: id}}
	return cmd
}
