package acp

import (
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/workspace/vm-agent/internal/childenv"
)

func startLocalProcess(cfg ProcessConfig) (*AgentProcess, error) {
	if cfg.WorkDir != "" {
		// In standalone (cf-container) mode the vm-agent owns the local
		// filesystem and there is no devcontainer to create the workspace
		// mount, so the configured work dir (derived as /workspaces/<repo>)
		// may not exist. Create it before resolving or starting the adapter.
		if err := os.MkdirAll(cfg.WorkDir, 0o755); err != nil {
			return nil, fmt.Errorf("failed to ensure local work dir %q: %w", cfg.WorkDir, err)
		}
	}
	processEnv := mergeProcessEnv(childenv.Environ(), cfg.EnvVars)
	if cfg.auditRelay {
		processEnv = withLocalToolBypass(processEnv)
	}
	command := resolveLocalProcessCommand(cfg.AcpCommand, processEnv)
	cmd := exec.Command(command, cfg.AcpArgs...)
	cmd.Env = processEnv
	if cfg.WorkDir != "" {
		cmd.Dir = cfg.WorkDir
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("failed to create stdin pipe: %w", err)
	}

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stdin.Close()
		return nil, fmt.Errorf("failed to create stdout pipe: %w", err)
	}

	stderr, err := cmd.StderrPipe()
	if err != nil {
		stdin.Close()
		stdout.Close()
		return nil, fmt.Errorf("failed to create stderr pipe: %w", err)
	}

	if err := cmd.Start(); err != nil {
		stdin.Close()
		stdout.Close()
		stderr.Close()
		return nil, fmt.Errorf("failed to start local agent process: %w", err)
	}

	slog.Info("ACP local agent process started", "command", cfg.AcpCommand, "pid", cmd.Process.Pid)

	gracePeriod := cfg.StopGracePeriod
	if gracePeriod <= 0 {
		gracePeriod = DefaultStopGracePeriod
	}
	stopTimeout := cfg.StopTimeout
	if stopTimeout <= 0 {
		stopTimeout = DefaultStopTimeout
	}

	return &AgentProcess{
		agentType:       cfg.AcpCommand,
		cmd:             cmd,
		stdin:           stdin,
		stdout:          stdout,
		stderr:          stderr,
		startTime:       time.Now(),
		stopGracePeriod: gracePeriod,
		stopTimeout:     stopTimeout,
		waitDone:        make(chan struct{}),
	}, nil
}

func resolveLocalProcessCommand(command string, envVars []string) string {
	if command == "" || strings.ContainsRune(command, os.PathSeparator) {
		return command
	}
	pathValue := ""
	for _, entry := range envVars {
		if key, value, ok := strings.Cut(entry, "="); ok && key == "PATH" {
			pathValue = value
		}
	}
	for _, dir := range filepath.SplitList(pathValue) {
		// Keep Go's ErrDot protection: profile runtime environments may select
		// an explicit absolute adapter directory, but an empty or relative PATH
		// entry must never make a repository executable implicit authority.
		if !filepath.IsAbs(dir) {
			continue
		}
		candidate := filepath.Join(dir, command)
		info, err := os.Stat(candidate)
		if err == nil && !info.IsDir() && info.Mode().Perm()&0o111 != 0 {
			return candidate
		}
	}
	return command
}

func mergeProcessEnv(ambient, overrides []string) []string {
	overrideValues := make(map[string]string, len(overrides))
	overrideOrder := make([]string, 0, len(overrides))
	for _, entry := range overrides {
		key, _, ok := strings.Cut(entry, "=")
		if !ok || key == "" {
			continue
		}
		if _, exists := overrideValues[key]; !exists {
			overrideOrder = append(overrideOrder, key)
		}
		overrideValues[key] = entry
	}

	merged := make([]string, 0, len(ambient)+len(overrideOrder))
	for _, entry := range ambient {
		key, _, ok := strings.Cut(entry, "=")
		if ok {
			if _, overridden := overrideValues[key]; overridden {
				continue
			}
		}
		merged = append(merged, entry)
	}
	for _, key := range overrideOrder {
		merged = append(merged, overrideValues[key])
	}
	return merged
}
