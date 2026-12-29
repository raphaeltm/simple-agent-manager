package server

import (
	"context"
	"fmt"
	"os/exec"
	"runtime"
	"strings"

	"github.com/workspace/vm-agent/internal/childenv"
)

// dockerBinaryPath is the docker CLI the workspace exec path runs. Tests replace it.
var dockerBinaryPath = "/usr/bin/docker"

func (s *Server) isStandaloneWorkspaceExec() bool {
	return s != nil && s.config != nil && s.config.IsStandaloneMode()
}

// standaloneWorkspaceCommands are the only programs the runtime itself may run in a standalone
// workspace.
var standaloneWorkspaceCommands = map[string]bool{
	"chmod": true, "test": true, "cat": true, "cp": true, "find": true, "git": true, "id": true, "mkdir": true, "printenv": true,
	"pwd": true, "realpath": true, "stat": true, "rm": true, "mv": true, "tar": true, "tee": true,
}

// macCommandsInBin are the ones of them that a Mac has in /bin. Linux images have all in /usr/bin.
var macCommandsInBin = map[string]bool{"chmod": true, "test": true, "cat": true, "cp": true, "mkdir": true, "pwd": true, "realpath": true, "rm": true, "mv": true}

// standaloneWorkspaceCommandPath never consults PATH: the workspace can write to directories on it.
func standaloneWorkspaceCommandPath(system, command string) (string, error) {
	if !standaloneWorkspaceCommands[command] {
		return "", fmt.Errorf("unsupported standalone workspace command %q", command)
	}
	if system == "darwin" && macCommandsInBin[command] {
		return "/bin/" + command, nil
	}
	return "/usr/bin/" + command, nil
}

func validateWorkspaceExecArgs(args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("workspace exec command is required")
	}
	if _, err := standaloneWorkspaceCommandPath(runtime.GOOS, args[0]); err != nil {
		return err
	}
	for _, arg := range args {
		if strings.ContainsRune(arg, '\x00') {
			return fmt.Errorf("workspace exec argument contains NUL byte")
		}
	}
	return nil
}

func dockerWorkspaceExecCommand(ctx context.Context, dockerArgs []string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, dockerBinaryPath)
	cmd.Args = append([]string{dockerBinaryPath}, dockerArgs...)
	return cmd
}

func (s *Server) workspaceExecCommand(ctx context.Context, containerID, user, workDir string, args ...string) (*exec.Cmd, error) {
	return s.workspaceExecCommandWithEnv(ctx, containerID, user, workDir, nil, args...)
}

func (s *Server) workspaceExecCommandWithEnv(ctx context.Context, containerID, user, workDir string, extraEnv []string, args ...string) (*exec.Cmd, error) {
	if err := validateWorkspaceExecArgs(args); err != nil {
		return nil, err
	}
	for _, entry := range extraEnv {
		key, value, ok := strings.Cut(entry, "=")
		if !ok || key == "" || strings.ContainsAny(key, "\x00\r\n") || strings.ContainsAny(value, "\x00\r\n") {
			return nil, fmt.Errorf("invalid workspace exec environment entry")
		}
	}

	if s.isStandaloneWorkspaceExec() {
		commandPath, err := standaloneWorkspaceCommandPath(runtime.GOOS, args[0])
		if err != nil {
			return nil, err
		}
		cmd := exec.CommandContext(ctx, commandPath, args[1:]...)
		if workDir != "" {
			cmd.Dir = workDir
		}
		cmd.Env = standaloneWorkspaceExecEnv(s.config.WorkspaceID, childenv.Environ(), extraEnv)
		return cmd, nil
	}

	dockerArgs := []string{"exec", "-i"}
	for _, entry := range extraEnv {
		dockerArgs = append(dockerArgs, "-e", entry)
	}
	if user != "" {
		dockerArgs = append(dockerArgs, "-u", user)
	}
	if workDir != "" {
		dockerArgs = append(dockerArgs, "-w", workDir)
	}
	dockerArgs = append(dockerArgs, containerID)
	dockerArgs = append(dockerArgs, args...)
	return dockerWorkspaceExecCommand(ctx, dockerArgs), nil
}

// Runtime-owned commands do not inherit an ACP process's scoped environment.
// Bind credential exchange to launch identity, overriding both inherited and
// caller-supplied scope. Tokens are fetched by the existing local helper.
func standaloneWorkspaceExecEnv(workspaceID string, inherited, extra []string) []string {
	env := make([]string, 0, len(inherited)+len(extra)+1)
	// The inherited environment never carries the agent's control-plane credentials,
	// whoever supplied it. Caller-supplied extra entries are the caller's choice.
	for _, entries := range [][]string{childenv.Filter(inherited), extra} {
		for _, entry := range entries {
			key, _, _ := strings.Cut(entry, "=")
			if key != "SAM_WORKSPACE_ID" && key != "GH_TOKEN" && key != "GITHUB_TOKEN" {
				env = append(env, entry)
			}
		}
	}
	return append(env, "SAM_WORKSPACE_ID="+strings.TrimSpace(workspaceID))
}
