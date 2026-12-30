package acp

import (
	"context"
	"fmt"
	"os/exec"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/childenv"
)

const agentStateUnwritable = "agent_state_unwritable"

// Folder is a logical name, never an environment value or stderr. In particular
// an override may contain credentials or unbounded text and must not be logged.
type agentStateError struct{ phase, folder, category string }

func (e *agentStateError) Error() string {
	return fmt.Sprintf("%s: phase=%s folder=%s category=%s", agentStateUnwritable, e.phase, e.folder, e.category)
}

// Immutable after publication under h.mu. Prompt requests capture it before
// I/O, so a process-exit monitor cannot erase the diagnostic prerequisites.
type agentStateCheck struct {
	process ProcessConfig
	timeout time.Duration
	folder  string
}

func (r preparedPromptRequest) checkStateBeforeRetry(ctx context.Context, attempt int) *agentStateError {
	if attempt <= 1 {
		return nil
	}
	return r.stateCheck.check(ctx, "prompt")
}

// Node is already a requirement of Claude's ACP adapter on every substrate.
// Probe the actual filesystem as that process's user, without reading files,
// changing existing modes, or parsing OS-specific stderr. Temporary entries are
// private and removed even when the file write fails.
const claudeStateCheckScript = `
const fs=require('fs'),path=require('path'),os=require('os');
let temporary;
try {
 const root=process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(),'.claude');
 const folder=path.resolve(root,'projects');
 fs.mkdirSync(folder,{recursive:true,mode:0o700});
 temporary=fs.mkdtempSync(path.join(folder,'.sam-write-'));
 fs.writeFileSync(path.join(temporary,'probe'),'',{flag:'wx',mode:0o600});
 process.stdout.write('ok');
} catch(e) {
 const codes={EACCES:'permission_denied',EPERM:'permission_denied',EROFS:'read_only',ENOTDIR:'not_directory',EEXIST:'not_directory',ENOSPC:'no_space',EDQUOT:'quota_exceeded'};
 process.stdout.write(codes[e.code] || 'unknown');
} finally {
 if(temporary) {try{fs.unlinkSync(path.join(temporary,'probe'));}catch{} try{fs.rmdirSync(temporary);}catch{}}
}
`

func (h *SessionHost) prepareAgentStateCheck(ctx context.Context, agentType string, startup *agentStartup) error {
	h.stateCheck = nil
	// Other harnesses do not write Claude's projects tree. Runtime-file HOME
	// ownership is fixed for all harnesses at the shared bootstrap writer.
	if agentType != "claude-code" {
		return nil
	}
	env := []string{}
	folder := "${CLAUDE_CONFIG_DIR:-~/.claude}/projects"
	for _, entry := range startup.envVars {
		key, _, ok := strings.Cut(entry, "=")
		if ok && (key == "HOME" || key == "CLAUDE_CONFIG_DIR" || key == "PATH") {
			env = append(env, entry)
		}
	}
	cfg := ProcessConfig{ContainerID: startup.containerID, ContainerUser: h.config.ContainerUser, WorkDir: h.config.ContainerWorkDir, EnvVars: env, AcpCommand: "node", AcpArgs: []string{"-e", claudeStateCheckScript}}
	switch launcher := h.config.ProcessLauncher.(type) {
	case DockerExecLauncher:
		cfg.DockerExecutable = launcher.DockerExecutable
	case *DockerExecLauncher:
		if launcher != nil {
			cfg.DockerExecutable = launcher.DockerExecutable
		}
	}
	check := &agentStateCheck{process: cfg, folder: folder, timeout: h.acpPhaseTimeouts().initialize}
	category := check.result(ctx)
	if category == "unknown" {
		h.reportLifecycle("warn", "Agent state directory check unavailable", map[string]interface{}{
			"error": "agent_state_check_unavailable", "phase": "startup", "folder": folder, "category": "unknown",
		})
	}
	if err := check.failure(category, "startup"); err != nil {
		h.stateFailure.Store(err)
		h.reportAgentStateError(err)
		return err
	}
	h.stateCheck = check
	return nil
}

// StateDirectoryFailure returns only SAM's bounded filesystem diagnosis, never
// an adapter error or stderr. Startup callbacks otherwise lose the typed cause.
func (h *SessionHost) StateDirectoryFailure() error {
	if err := h.stateFailure.Load(); err != nil {
		return err
	}
	return nil
}

func (c *agentStateCheck) check(ctx context.Context, phase string) *agentStateError {
	if c == nil {
		return nil
	}
	return c.failure(c.result(ctx), phase)
}

func (c *agentStateCheck) failure(category, phase string) *agentStateError {
	switch category {
	case "permission_denied", "read_only", "not_directory", "no_space", "quota_exceeded":
		return &agentStateError{phase: phase, folder: c.folder, category: category}
	default:
		return nil
	}
}

// Unknown is deliberately different from a successful probe. It does not
// establish an unwritable directory and must not refuse a working launch.
func (c *agentStateCheck) result(ctx context.Context) string {
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	cfg := c.process
	var cmd *exec.Cmd
	if cfg.ContainerID != "" {
		args, file, err := buildDockerExecArgs(cfg)
		if err != nil {
			return "unknown"
		}
		defer removeEnvFile(file)
		docker := cfg.DockerExecutable
		if docker == "" {
			docker = DefaultDockerExecutable
		}
		cmd = exec.CommandContext(ctx, docker, args...)
	} else {
		env := mergeProcessEnv(childenv.Environ(), cfg.EnvVars)
		cmd = exec.CommandContext(ctx, resolveLocalProcessCommand("node", env), cfg.AcpArgs...)
		cmd.Env = env
		cmd.Dir = cfg.WorkDir
	}
	output := &tailBuffer{}
	cmd.Stdout = output // stderr deliberately discarded; even failures carry no text
	if err := cmd.Run(); err != nil {
		return "unknown"
	}
	switch category := output.String(); category {
	case "ok", "permission_denied", "read_only", "not_directory", "no_space", "quota_exceeded":
		return category
	default:
		return "unknown"
	}
}

func (h *SessionHost) reportAgentStateError(err *agentStateError) {
	h.reportLifecycle("warn", "Agent state directory is not writable", map[string]interface{}{
		"error": agentStateUnwritable, "phase": err.phase, "folder": err.folder, "category": err.category,
	})
}
