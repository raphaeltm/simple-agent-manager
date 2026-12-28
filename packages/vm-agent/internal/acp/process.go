// Package acp provides the ACP gateway that bridges WebSocket connections to
// agent subprocess stdio (NDJSON) for the Agent Client Protocol.
package acp

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	// DefaultStopGracePeriod is how long Stop() waits after SIGTERM before
	// escalating to SIGKILL. Configurable via ProcessConfig.StopGracePeriod.
	DefaultStopGracePeriod = 5 * time.Second

	// DefaultStopTimeout bounds the host-process exit wait; Docker commands
	// have separate deadlines. Configurable via ProcessConfig.StopTimeout.
	DefaultStopTimeout = 10 * time.Second

	// DefaultContainerSignalTimeout bounds each Docker process inspection/signal.
	// Override via ProcessConfig.ContainerSignalTimeout for slower containers.
	DefaultContainerSignalTimeout = 3 * time.Second
	// DefaultDockerExecutable is the Docker CLI installed by cloud-init.
	// ProcessConfig.DockerExecutable supplies an explicit alternative in tests.
	DefaultDockerExecutable = "/usr/bin/docker"
)

// AgentProcess manages an ACP-compliant agent subprocess running inside the
// devcontainer via docker exec. It pipes stdin/stdout for NDJSON communication.
//
// The host docker client has its own process group. Container processes use a
// distinct launch marker and PID/starttime identities; host PGIDs do not cross
// the container PID namespace.
type AgentProcess struct {
	agentType                   string
	cmd                         *exec.Cmd
	stdin                       io.WriteCloser
	stdout                      io.ReadCloser
	stderr                      io.ReadCloser
	containerID                 string
	containerOwner              string
	dockerExecutable            string
	containerMarkerScan         bool
	containerCleanupUnavailable bool
	containerRootPID            int
	containerRootStart          string
	containerSessionID          int
	containerSessionStart       string
	containerTargets            map[int]string
	containerSignalTimeout      time.Duration
	startTime                   time.Time
	stopGracePeriod             time.Duration
	stopTimeout                 time.Duration
	mu                          sync.Mutex
	stopped                     bool
	recoveryMu                  sync.Mutex
	recoveryNotify              recoveryNotify

	// envFilePath is the tmpfs-backed file containing secret env vars.
	// Cleaned up after the process exits (in Wait) rather than immediately
	// after cmd.Start(), because the docker CLI reads the file asynchronously
	// after the process is forked.
	envFilePath string

	// waitOnce ensures cmd.Wait() is called exactly once; both Stop() and
	// monitorProcessExit call Wait(), and Go's exec.Cmd panics or returns
	// ECHILD on the second call.
	waitOnce sync.Once
	waitErr  error
	waitDone chan struct{} // closed when cmd.Wait() returns
}

// ProcessLauncher starts an ACP agent process. The docker implementation keeps
// the existing devcontainer behavior; the local implementation is used by the
// Cloudflare Container standalone spike.
type ProcessLauncher interface {
	Start(ProcessConfig) (*AgentProcess, error)
}

type DockerExecLauncher struct {
	// Empty uses the absolute Docker CLI installed by cloud-init.
	DockerExecutable string
}

func (l DockerExecLauncher) Start(cfg ProcessConfig) (*AgentProcess, error) {
	if cfg.DockerExecutable == "" {
		cfg.DockerExecutable = l.DockerExecutable
	}
	return startProcessWithMode(cfg, true)
}

type LocalLauncher struct{}

func (LocalLauncher) Start(cfg ProcessConfig) (*AgentProcess, error) {
	return startProcessWithMode(cfg, false)
}

// ProcessConfig holds configuration for spawning an agent process.
type ProcessConfig struct {
	// Only SAM's HTTPS relay requires bypassing local tools.
	auditRelay bool
	// DockerExecutable is an absolute host CLI path. Empty uses DefaultDockerExecutable.
	DockerExecutable string
	// ContainerID is the Docker container to exec into.
	ContainerID string
	// ContainerUser is the user to run as inside the container.
	ContainerUser string
	// AcpCommand is the binary name (e.g., "claude-agent-acp").
	AcpCommand string
	// AcpArgs are additional CLI arguments (e.g., ["--acp"]).
	AcpArgs []string
	// EnvVars are environment variables to set (e.g., "ANTHROPIC_API_KEY=sk-...").
	EnvVars []string
	// SecretEnvKeys marks env var names that must be treated as secret even if
	// their names do not match SAM's secret-name heuristic.
	SecretEnvKeys map[string]bool
	// WorkDir is the working directory inside the container.
	WorkDir string
	// StopGracePeriod is how long Stop() waits after SIGTERM before SIGKILL.
	// Zero uses DefaultStopGracePeriod.
	StopGracePeriod time.Duration
	// ContainerSignalTimeout bounds each container inspection/signal command.
	// Zero uses DefaultContainerSignalTimeout.
	ContainerSignalTimeout time.Duration
	// StopTimeout bounds the host-process exit wait. Zero uses DefaultStopTimeout.
	StopTimeout time.Duration
}

// StartProcess spawns an agent process inside the devcontainer.
// The process communicates via NDJSON over stdin/stdout.
// The Docker client has a host process group; container ownership is established
// separately by a kernel session and per-launch marker.
func StartProcess(cfg ProcessConfig) (*AgentProcess, error) {
	return DockerExecLauncher{}.Start(cfg)
}

func StartLocalProcess(cfg ProcessConfig) (*AgentProcess, error) {
	return LocalLauncher{}.Start(cfg)
}

func startProcessWithMode(cfg ProcessConfig, dockerExec bool) (*AgentProcess, error) {
	if dockerExec {
		return startDockerExecProcess(cfg)
	}
	return startLocalProcess(cfg)
}

type processPipes struct {
	stdin  io.WriteCloser
	stdout io.ReadCloser
	stderr io.ReadCloser
}

func splitProcessEnvVars(envVars []string, explicitSecretKeys map[string]bool) (secrets []string, nonSecrets []string) {
	for _, env := range envVars {
		key, _, ok := strings.Cut(env, "=")
		explicitSecret := ok && explicitSecretKeys != nil && explicitSecretKeys[key]
		if explicitSecret || isSecretEnvVar(env) {
			secrets = append(secrets, env)
		} else {
			nonSecrets = append(nonSecrets, env)
		}
	}
	return secrets, nonSecrets
}

func buildDockerExecArgs(cfg ProcessConfig) ([]string, string, error) {
	args := []string{"exec", "-i"}

	if cfg.ContainerUser != "" {
		args = append(args, "-u", cfg.ContainerUser)
	}
	if cfg.WorkDir != "" {
		args = append(args, "-w", cfg.WorkDir)
	}

	// Separate secret env vars from non-secret ones. Secrets are written to
	// a tmpfs-backed file and passed via --env-file to avoid exposing them
	// in /proc/<pid>/cmdline on the host.
	secrets, nonSecrets := splitProcessEnvVars(cfg.EnvVars, cfg.SecretEnvKeys)

	for _, env := range nonSecrets {
		args = append(args, "-e", env)
	}

	// Write secrets to env file. Failing here is fatal — falling back to -e flags
	// would expose secrets in the process table (visible via `ps`).
	var envFilePath string
	if len(secrets) > 0 {
		path, err := writeSecretEnvFile(secrets)
		if err != nil {
			return nil, "", fmt.Errorf("failed to write secret env file: %w", err)
		}
		envFilePath = path
		args = append(args, "--env-file", envFilePath)
	}

	args = append(args, cfg.ContainerID, cfg.AcpCommand)
	args = append(args, cfg.AcpArgs...)
	return args, envFilePath, nil
}

func openProcessPipes(cmd *exec.Cmd, envFilePath string) (processPipes, error) {
	stdin, err := cmd.StdinPipe()
	if err != nil {
		removeEnvFile(envFilePath)
		return processPipes{}, fmt.Errorf("failed to create stdin pipe: %w", err)
	}

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stdin.Close()
		removeEnvFile(envFilePath)
		return processPipes{}, fmt.Errorf("failed to create stdout pipe: %w", err)
	}

	stderr, err := cmd.StderrPipe()
	if err != nil {
		stdin.Close()
		stdout.Close()
		removeEnvFile(envFilePath)
		return processPipes{}, fmt.Errorf("failed to create stderr pipe: %w", err)
	}
	return processPipes{stdin: stdin, stdout: stdout, stderr: stderr}, nil
}

func closeProcessPipes(pipes processPipes) {
	if pipes.stdin != nil {
		pipes.stdin.Close()
	}
	if pipes.stdout != nil {
		pipes.stdout.Close()
	}
	if pipes.stderr != nil {
		pipes.stderr.Close()
	}
}

func removeEnvFile(path string) {
	if path != "" {
		os.Remove(path)
	}
}

func startDockerExecProcess(cfg ProcessConfig) (*AgentProcess, error) {
	dockerExecutable := cfg.DockerExecutable
	if dockerExecutable == "" {
		dockerExecutable = DefaultDockerExecutable
	}
	if !filepath.IsAbs(dockerExecutable) {
		return nil, errors.New("Docker executable must be an absolute path")
	}

	// Per-launch identity survives adapter exec wrappers and ordinary child forks.
	var ownerBytes [16]byte
	if _, err := rand.Read(ownerBytes[:]); err != nil {
		return nil, fmt.Errorf("generate container process ownership: %w", err)
	}
	owner := hex.EncodeToString(ownerBytes[:])
	cfg.EnvVars = mergeProcessEnv(cfg.EnvVars, []string{containerOwnerEnv + "=" + owner})
	caps := containerCapabilitiesFor(cfg, dockerExecutable, owner)
	launchCfg := containerLaunchConfig(cfg, caps)
	if !caps.session || !caps.marker || !caps.proc {
		slog.Warn("Container agent cleanup using reduced ownership capabilities", "containerId", cfg.ContainerID, "reason", caps.reason())
	}
	args, envFilePath, err := buildDockerExecArgs(launchCfg)
	if err != nil {
		return nil, err
	}

	cmd := exec.Command(dockerExecutable, args...)

	// Place the process in its own process group so we can signal the entire
	// tree (docker exec CLI + its children) via negative PGID in Stop().
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	pipes, err := openProcessPipes(cmd, envFilePath)
	if err != nil {
		return nil, err
	}

	if err := cmd.Start(); err != nil {
		closeProcessPipes(pipes)
		removeEnvFile(envFilePath)
		return nil, fmt.Errorf("failed to start agent process: %w", err)
	}

	slog.Info("ACP agent process started", "command", cfg.AcpCommand, "container", cfg.ContainerID, "pid", cmd.Process.Pid)

	gracePeriod := cfg.StopGracePeriod
	if gracePeriod <= 0 {
		gracePeriod = DefaultStopGracePeriod
	}
	stopTimeout := cfg.StopTimeout
	if stopTimeout <= 0 {
		stopTimeout = DefaultStopTimeout
	}

	process := &AgentProcess{
		agentType:                   cfg.AcpCommand,
		cmd:                         cmd,
		stdin:                       pipes.stdin,
		stdout:                      pipes.stdout,
		stderr:                      pipes.stderr,
		containerID:                 cfg.ContainerID,
		containerOwner:              owner,
		containerMarkerScan:         caps.marker,
		containerCleanupUnavailable: !caps.proc,
		dockerExecutable:            dockerExecutable,
		containerSignalTimeout:      cfg.ContainerSignalTimeout,
		envFilePath:                 envFilePath,
		startTime:                   time.Now(),
		stopGracePeriod:             gracePeriod,
		stopTimeout:                 stopTimeout,
		waitDone:                    make(chan struct{}),
	}
	if caps.proc {
		if err := process.awaitContainerSession(); err != nil {
			_ = process.Stop()
			return nil, err
		}
	}
	return process, nil
}

// Stdin returns the writer to the agent's stdin (for sending NDJSON).
func (p *AgentProcess) Stdin() io.Writer {
	return p.stdin
}

// Stdout returns the reader from the agent's stdout (for reading NDJSON).
func (p *AgentProcess) Stdout() io.Reader {
	return p.stdout
}

// Stderr returns the reader from the agent's stderr (for error monitoring).
func (p *AgentProcess) Stderr() io.Reader {
	return p.stderr
}

// Stop gracefully terminates the agent process using a multi-stage sequence:
//  1. Close stdin to signal the agent to exit on its own.
//  2. Send SIGTERM inside the container to the actual agent processes.
//     Killing only the host-side `docker exec` process (via PGID signals)
//     does NOT terminate the processes inside the container — they run in
//     a separate PID namespace and will keep consuming resources.
//  3. Wait for the container grace period without closing its Docker transport.
//  4. If still running after grace period, SIGKILL both inside and outside.
//
// Docker commands have a configurable per-command deadline; the host-process
// exit wait is bounded by stopTimeout.
func (p *AgentProcess) Stop() error {
	p.mu.Lock()
	defer p.mu.Unlock()

	if p.stopped {
		return nil
	}
	p.stopped = true

	pid := 0
	if p.cmd != nil && p.cmd.Process != nil {
		pid = p.cmd.Process.Pid
	}
	slog.Info("Stopping ACP agent process", "agentType", p.agentType, "pid", pid, "container", p.containerID)

	// Capture descendants before EOF can make their marked parent exit. Retain
	// PID/starttime identities across TERM so reparented, env-cleared children
	// remain owned during escalation.
	cleanupErr := p.captureContainerProcesses()
	// Close stdin to signal the agent to exit gracefully.
	if p.stdin != nil {
		p.stdin.Close()
	}

	if p.cmd == nil || p.cmd.Process == nil {
		// No host process, but container processes may still be running.
		return errors.Join(cleanupErr, p.killContainerProcesses(syscall.SIGKILL))
	}

	// Trigger the Wait-once machinery so waitDone closes when the process exits.
	// This also starts cmd.Wait() if it hasn't been called yet.
	go func() { _ = p.Wait() }()
	waitCh := p.waitDone

	// Bound the host-process exit wait; Docker commands have separate deadlines.
	stopContext, cancelStop := context.WithTimeout(context.Background(), p.stopTimeout)
	defer cancelStop()
	deadline := stopContext.Done()

	// Stage 1: SIGTERM inside the container. This is the critical step —
	// the agent processes (claude-agent-acp, claude) run inside the container's
	// PID namespace. Host-side PGID signals only affect docker exec itself.
	cleanupErr = errors.Join(cleanupErr, p.killContainerProcesses(syscall.SIGTERM))

	// Local processes need host signals. For Docker, keep the transport alive
	// through the container grace period; killing it early would falsely look
	// like successful container exit and force immediate KILL escalation.
	pgid := pid
	if p.containerID == "" {
		if err := syscall.Kill(-pgid, syscall.SIGTERM); err != nil {
			slog.Warn("SIGTERM to process group failed", "pgid", pgid, "error", err)
		}
	}

	// Wait for graceful exit or grace period expiry.
	graceTimer := time.NewTimer(p.stopGracePeriod)
	defer graceTimer.Stop()

	select {
	case <-waitCh:
		slog.Info("Agent process exited after SIGTERM", "agentType", p.agentType, "pid", pid)
		// docker exec exiting does not prove its container descendants exited.
		return errors.Join(cleanupErr, p.killContainerProcesses(syscall.SIGKILL))
	case <-graceTimer.C:
		slog.Warn("Agent process did not exit within grace period, sending SIGKILL",
			"agentType", p.agentType, "pid", pid, "gracePeriod", p.stopGracePeriod)
	case <-deadline:
		slog.Error("Agent process stop deadline reached during SIGTERM phase, sending SIGKILL",
			"agentType", p.agentType, "pid", pid)
	}

	// Stage 3: SIGKILL inside the container, then to host-side process group.
	cleanupErr = errors.Join(cleanupErr, p.killContainerProcesses(syscall.SIGKILL))
	if err := syscall.Kill(-pgid, syscall.SIGKILL); err != nil {
		slog.Warn("SIGKILL to process group failed", "pgid", pgid, "error", err)
	}

	// Wait for the process to actually exit (or deadline).
	select {
	case <-waitCh:
		slog.Info("Agent process exited after SIGKILL", "agentType", p.agentType, "pid", pid)
	case <-deadline:
		slog.Error("Agent process did not exit after SIGKILL within deadline",
			"agentType", p.agentType, "pid", pid, "timeout", p.stopTimeout)
		return errors.Join(cleanupErr, fmt.Errorf("agent process %d did not exit within %s", pid, p.stopTimeout))
	}

	return cleanupErr
}

// Wait waits for the agent process to exit and returns the error (if any).
// Safe to call from multiple goroutines — cmd.Wait() is invoked exactly once.
// Also cleans up the tmpfs-backed secret env file if one was created.
func (p *AgentProcess) Wait() error {
	p.waitOnce.Do(func() {
		p.waitErr = p.cmd.Wait()
		// Clean up the secret env file now that the process has exited.
		// We defer this to Wait() rather than doing it right after cmd.Start()
		// because the docker CLI reads --env-file asynchronously after fork.
		if p.envFilePath != "" {
			if removeErr := os.Remove(p.envFilePath); removeErr != nil && !os.IsNotExist(removeErr) {
				slog.Warn("Failed to remove secret env file", "path", p.envFilePath, "error", removeErr)
			}
		}
		close(p.waitDone)
	})
	<-p.waitDone
	return p.waitErr
}
