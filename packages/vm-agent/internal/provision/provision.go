// Package provision handles system-level provisioning that was previously done
// by cloud-init. By running these steps inside the vm-agent, we get:
//   - Immediate heartbeats (agent starts in ~30s instead of 8-12 min)
//   - Full observability via the eventstore (every step is logged + downloadable)
//   - Better error handling (retries, fallbacks, structured logging)
package provision

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/eventstore"
)

// eventID returns a random hex ID for eventstore primary keys.
// Using an empty ID collides with INSERT OR IGNORE and silently drops
// subsequent events, which masked phase timings on the first staging test.
func eventID() string {
	buf := make([]byte, 8)
	_, _ = rand.Read(buf)
	return hex.EncodeToString(buf)
}

// Status tracks the progress of system provisioning.
type Status struct {
	mu          sync.RWMutex
	Phase       string    `json:"phase"`
	StartedAt   time.Time `json:"startedAt"`
	CompletedAt time.Time `json:"completedAt,omitempty"`
	Error       string    `json:"error,omitempty"`
	Steps       []Step    `json:"steps"`
}

// StatusSnapshot is a lock-free copy of provisioning status for callers.
type StatusSnapshot struct {
	Phase       string    `json:"phase"`
	StartedAt   time.Time `json:"startedAt"`
	CompletedAt time.Time `json:"completedAt,omitempty"`
	Error       string    `json:"error,omitempty"`
	Steps       []Step    `json:"steps"`
}

// Step represents one provisioning step.
type Step struct {
	Name        string    `json:"name"`
	Status      string    `json:"status"` // pending, running, completed, failed, skipped
	StartedAt   time.Time `json:"startedAt,omitempty"`
	CompletedAt time.Time `json:"completedAt,omitempty"`
	DurationMs  int64     `json:"durationMs,omitempty"`
	Error       string    `json:"error,omitempty"`
}

func (s *Status) setStep(name, status string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.Steps {
		if s.Steps[i].Name == name {
			s.Steps[i].Status = status
			if status == "running" {
				s.Steps[i].StartedAt = time.Now()
			}
			if status == "completed" || status == "failed" {
				s.Steps[i].CompletedAt = time.Now()
				if !s.Steps[i].StartedAt.IsZero() {
					s.Steps[i].DurationMs = time.Since(s.Steps[i].StartedAt).Milliseconds()
				}
			}
			return
		}
	}
}

func (s *Status) setStepError(name, errMsg string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.Steps {
		if s.Steps[i].Name == name {
			s.Steps[i].Error = errMsg
			return
		}
	}
}

// GetStatus returns a snapshot of the current provisioning status.
func (s *Status) GetStatus() StatusSnapshot {
	s.mu.RLock()
	defer s.mu.RUnlock()
	cp := StatusSnapshot{
		Phase:       s.Phase,
		StartedAt:   s.StartedAt,
		CompletedAt: s.CompletedAt,
		Error:       s.Error,
		Steps:       make([]Step, len(s.Steps)),
	}
	copy(cp.Steps, s.Steps)
	return cp
}

// Config holds provisioning configuration.
type Config struct {
	// VMAgentPort is the port the vm-agent listens on (for firewall rules).
	VMAgentPort string
	// CFIPFetchTimeout is the timeout in seconds for fetching Cloudflare IPs.
	CFIPFetchTimeout string
	// SkipFirewall skips firewall setup (for testing).
	SkipFirewall bool
	// SkipNodeJS skips Node.js installation (if already present).
	SkipNodeJS bool
	// SkipDocker skips Docker installation (for testing).
	SkipDocker bool
	// Rootless, when set, runs workspaces on a Docker daemon owned by an ordinary
	// user instead of root's (see provision_rootless.go).
	Rootless RootlessDocker
}

// Run executes all system provisioning steps. It is safe to call from a goroutine.
// Each step is logged to the eventstore for observability.
func Run(ctx context.Context, cfg Config, es *eventstore.Store) (*Status, error) {
	return run(ctx, cfg, es, hostStepsDefault)
}

// Provisioning step names, as recorded in Status and the event store.
const (
	stepPackages        = "packages"
	stepDocker          = "docker"
	stepBuildx          = "buildx-plugin"
	stepCompose         = "compose-plugin"
	stepModelRunner     = "docker-model-runner"
	stepFirewall        = "firewall"
	stepTLSPermissions  = "tls-permissions"
	stepNodeJS          = "nodejs-install"
	stepDevcontainerCLI = "devcontainer-cli"
	stepImagePrepull    = "image-prepull"
	stepJournald        = "journald-config"
	stepDockerRestart   = "docker-restart"
	stepMetadataBlock   = "metadata-block"
)

// provisionRun carries one provisioning pass: its status, event store and context.
type provisionRun struct {
	ctx    context.Context
	es     *eventstore.Store
	status *Status
}

func (p *provisionRun) logStep(name, stepStatus, msg string, durationMs int64) {
	slog.Info("provision: "+msg, "step", name, "status", stepStatus)
	if p.es == nil {
		return
	}
	detail := map[string]interface{}{
		"step":   name,
		"status": stepStatus,
	}
	if durationMs > 0 {
		detail["durationMs"] = durationMs
	}
	p.es.Append(eventstore.EventRecord{
		ID:        eventID(),
		Level:     "info",
		Type:      "provision." + name,
		Message:   msg,
		Detail:    detail,
		CreatedAt: time.Now().UTC().Format(time.RFC3339),
	})
}

func (p *provisionRun) runStep(name string, fn func(context.Context) error) error {
	p.status.setStep(name, "running")
	p.logStep(name, "started", "Starting "+name, 0)
	start := time.Now()

	if err := fn(p.ctx); err != nil {
		elapsed := time.Since(start)
		p.status.setStep(name, "failed")
		p.status.setStepError(name, err.Error())
		p.logStep(name, "failed", fmt.Sprintf("%s failed after %s: %s", name, elapsed.Round(time.Millisecond), err), elapsed.Milliseconds())
		return fmt.Errorf("provision step %s failed: %w", name, err)
	}

	elapsed := time.Since(start)
	p.status.setStep(name, "completed")
	p.logStep(name, "completed", fmt.Sprintf("%s completed in %s", name, elapsed.Round(time.Millisecond)), elapsed.Milliseconds())
	return nil
}

// bestEffort runs a step whose failure is logged and provisioning continues.
// A skipped step is recorded as skipped.
func (p *provisionRun) bestEffort(name string, skip bool, warning string, fn func(context.Context) error) {
	if skip {
		p.status.setStep(name, "skipped")
		return
	}
	if err := p.runStep(name, fn); err != nil {
		slog.Warn(warning, "error", err)
	}
}

// required runs a step whose failure ends provisioning.
func (p *provisionRun) required(name string, fn func(context.Context) error) error {
	if err := p.runStep(name, fn); err != nil {
		p.status.Phase = "failed"
		p.status.Error = err.Error()
		return err
	}
	return nil
}

func run(ctx context.Context, cfg Config, es *eventstore.Store, st hostSteps) (*Status, error) {
	status := &Status{Phase: "running", StartedAt: time.Now()}
	for _, name := range []string{
		stepPackages, stepDocker, stepBuildx, stepCompose, stepModelRunner, stepFirewall,
		stepTLSPermissions, stepNodeJS, stepDevcontainerCLI, stepImagePrepull, stepJournald,
		stepDockerRestart, stepMetadataBlock,
	} {
		status.Steps = append(status.Steps, Step{Name: name, Status: "pending"})
	}
	p := &provisionRun{ctx: ctx, es: es, status: status}

	// Step 1: Install basic packages (git, jq, etc.)
	p.bestEffort(stepPackages, false, "Package installation failed, continuing", st.packages)

	if err := p.dockerSteps(cfg, st); err != nil {
		return status, err
	}

	// Step 3: Firewall (needed for Cloudflare-only access to vm-agent port)
	p.bestEffort(stepFirewall, cfg.SkipFirewall, "Firewall setup failed, continuing without firewall", func(ctx context.Context) error {
		return st.firewall(ctx, cfg.VMAgentPort, cfg.CFIPFetchTimeout)
	})
	if !cfg.SkipFirewall {
		// Flush any pooled control-plane sockets: firewall install can break
		// in-flight connections without closing them, leaving dead sockets
		// in the Go transport pool for up to IdleConnTimeout (30s post-fix).
		config.CloseIdleControlPlaneConnections()
	}

	// Step 4: TLS key permissions
	p.bestEffort(stepTLSPermissions, false, "TLS permission hardening failed, continuing", func(context.Context) error {
		return st.tlsPermissions()
	})

	// Step 5: Node.js install (needed for devcontainer CLI). Fatal: the CLI needs it.
	if cfg.SkipNodeJS {
		status.setStep(stepNodeJS, "skipped")
	} else if err := p.required(stepNodeJS, st.nodeJS); err != nil {
		return status, err
	}

	// Step 6: devcontainer CLI
	if err := p.required(stepDevcontainerCLI, st.devcontainerCLI); err != nil {
		return status, err
	}

	// Step 7: Base image pre-pull (background — don't block)
	var pullWg sync.WaitGroup
	pullWg.Add(1)
	go func() {
		defer pullWg.Done()
		p.prepullBaseImage(st)
	}()

	// Step 8: Journald config
	p.bestEffort(stepJournald, false, "Journald restart failed, continuing", func(context.Context) error {
		return st.journald()
	})

	// Wait for image pull before Docker restart (restart kills in-progress pulls)
	pullWg.Wait()

	if err := p.finishDocker(cfg, st); err != nil {
		return status, err
	}

	status.Phase = "completed"
	status.CompletedAt = time.Now()
	totalElapsed := time.Since(status.StartedAt)
	p.logStep("all", "completed", fmt.Sprintf("System provisioning completed in %s", totalElapsed.Round(time.Millisecond)), totalElapsed.Milliseconds())

	return status, nil
}

// dockerSteps installs Docker (step 2, fatal) and its plugins (steps 2a-2c, best effort).
func (p *provisionRun) dockerSteps(cfg Config, st hostSteps) error {
	// Step 2: Docker install + start (needed for devcontainers). Fatal: everything
	// depends on it.
	if cfg.SkipDocker {
		p.status.setStep(stepDocker, "skipped")
	} else if err := p.required(stepDocker, func(ctx context.Context) error {
		if cfg.Rootless != nil {
			return setupRootlessDocker(ctx, cfg.Rootless)
		}
		return st.installDocker(ctx)
	}); err != nil {
		return err
	}

	// Steps 2a-2c add to root's Docker install. The rootless setup installs its own pinned
	// buildx and Compose plugins from Docker's verified repository, and Model Runner is
	// for deployment nodes, never rootless ones, so a rootless node skips all three.
	skipPlugins := cfg.SkipDocker || cfg.Rootless != nil

	// Step 2a: The BuildKit builder, for the devcontainer image cache. Without it
	// devcontainers build with the legacy builder and no cache.
	p.bestEffort(stepBuildx, skipPlugins, "Docker buildx plugin install failed, continuing", st.buildx)

	// Step 2b: Ensure a modern Docker Compose plugin. The Hetzner docker-ce base
	// image (and the docker.io apt fallback) ship a compose plugin older than
	// v2.35, which rejects Docker Model Runner `provider:` services during
	// `docker compose config` — breaking host-side build-and-publish for Model
	// Runner compose files. A too-old plugin only affects the newer compose
	// schema, so ordinary deploys still work if this fails.
	p.bestEffort(stepCompose, skipPlugins, "Docker Compose plugin upgrade failed, continuing", st.compose)

	// Step 2c: Docker Model Runner. Deployment compose files may declare
	// `provider: {type: model}` services (Docker Model Runner). The runner is a
	// host-managed daemon + CLI plugin (`docker model`) that serves model
	// inference and is wired into dependent services via auto-injected
	// {SERVICE}_URL/{SERVICE}_MODEL env vars. App nodes without model services
	// still deploy normally if this fails.
	p.bestEffort(stepModelRunner, skipPlugins, "Docker Model Runner install failed, continuing", st.modelRunner)
	return nil
}

func (p *provisionRun) prepullBaseImage(st hostSteps) {
	p.status.setStep(stepImagePrepull, "running")
	p.logStep(stepImagePrepull, "started", "Starting base image pre-pull (background)", 0)
	start := time.Now()
	err := st.pullBaseImage(p.ctx)
	elapsed := time.Since(start)
	if err != nil {
		p.status.setStep(stepImagePrepull, "failed")
		p.status.setStepError(stepImagePrepull, err.Error())
		p.logStep(stepImagePrepull, "failed", fmt.Sprintf("Image pre-pull failed after %s: %s", elapsed.Round(time.Millisecond), err), elapsed.Milliseconds())
		return
	}
	p.status.setStep(stepImagePrepull, "completed")
	p.logStep(stepImagePrepull, "completed", fmt.Sprintf("Image pre-pull completed in %s", elapsed.Round(time.Millisecond)), elapsed.Milliseconds())
}

// finishDocker restarts root's daemon (step 9) and installs the metadata block
// (step 10). On the user's daemon the block is fatal: a node that cannot keep
// containers away from the metadata service must not run workspaces.
func (p *provisionRun) finishDocker(cfg Config, st hostSteps) error {
	// Step 9: Docker restart (picks up journald log driver + DNS config). The user's
	// daemon reads its configuration when setup starts it, and stays up afterwards.
	p.bestEffort(stepDockerRestart, cfg.Rootless != nil, "Docker restart failed, continuing", st.restartDocker)
	// Flush any pooled control-plane sockets: Docker restart recreates the
	// docker0/veth bridges and invalidates nf_conntrack entries, which can
	// silently break pooled TCP connections to the control plane.
	config.CloseIdleControlPlaneConnections()

	// Step 10: Metadata block service
	if cfg.Rootless != nil {
		return p.required(stepMetadataBlock, func(ctx context.Context) error {
			return blockRootlessMetadata(ctx, cfg.Rootless)
		})
	}
	p.bestEffort(stepMetadataBlock, false, "Metadata block setup failed, continuing", st.metadataBlockService)
	return nil
}

// runCommand executes a shell command and returns combined output on failure.
func runCommand(ctx context.Context, name string, args ...string) error {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	return cmd.Run()
}

// runShell executes a shell command string.
func runShell(ctx context.Context, script string) error {
	cmd := exec.CommandContext(ctx, "bash", "-c", script)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	return cmd.Run()
}

func installPackages(ctx context.Context) error {
	// Install basic utilities needed for provisioning and workspace operations.
	// Docker is handled separately in installDocker().
	return runShell(ctx, "DEBIAN_FRONTEND=noninteractive apt-get update -qq && "+
		"DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git curl wget jq htop vim")
}

func installFirewall(ctx context.Context, vmAgentPort, cfIPFetchTimeout string) error {
	// Install iptables-persistent
	if err := runShell(ctx, `echo iptables-persistent iptables-persistent/autosave_v4 boolean true | debconf-set-selections && `+
		`echo iptables-persistent iptables-persistent/autosave_v6 boolean true | debconf-set-selections && `+
		`DEBIAN_FRONTEND=noninteractive apt-get install -y iptables-persistent`); err != nil {
		return fmt.Errorf("iptables-persistent install failed: %w", err)
	}

	// Run the firewall setup script (written by cloud-init write_files)
	if _, err := os.Stat("/etc/sam/firewall/setup-firewall.sh"); err == nil {
		if err := runCommand(ctx, "/etc/sam/firewall/setup-firewall.sh"); err != nil {
			return fmt.Errorf("firewall setup script failed: %w", err)
		}
	} else {
		slog.Warn("Firewall script not found, skipping", "path", "/etc/sam/firewall/setup-firewall.sh")
	}

	return nil
}

func hardenTLSPermissions() error {
	keyPath := "/etc/sam/tls/origin-ca-key.pem"
	if _, err := os.Stat(keyPath); err != nil {
		return nil // No key file, nothing to do
	}
	if err := os.Chmod(keyPath, 0600); err != nil {
		return fmt.Errorf("chmod failed: %w", err)
	}
	// chown to root:root
	if err := os.Chown(keyPath, 0, 0); err != nil {
		return fmt.Errorf("chown failed: %w", err)
	}
	return nil
}

func installNodeJS(ctx context.Context) error {
	// Check if already installed
	if path, err := exec.LookPath("node"); err == nil {
		out, _ := exec.CommandContext(ctx, path, "--version").Output()
		slog.Info("Node.js already installed", "version", strings.TrimSpace(string(out)))
		return nil
	}

	if err := runShell(ctx, "curl -fsSL https://deb.nodesource.com/setup_22.x | bash -"); err != nil {
		return fmt.Errorf("nodesource setup failed: %w", err)
	}
	if err := runShell(ctx, "apt-get install -y nodejs"); err != nil {
		return fmt.Errorf("nodejs install failed: %w", err)
	}
	return nil
}

func installDevcontainerCLI(ctx context.Context) error {
	// Check if already installed
	if _, err := exec.LookPath("devcontainer"); err == nil {
		slog.Info("devcontainer CLI already installed")
		return nil
	}

	if err := runShell(ctx, "npm install -g @devcontainers/cli"); err != nil {
		return fmt.Errorf("devcontainer CLI install failed: %w", err)
	}
	return nil
}

func pullBaseImage(ctx context.Context) error {
	return runShell(ctx, "docker pull "+config.DefaultDevcontainerImage)
}

func restartJournald() error {
	if err := os.MkdirAll("/etc/systemd/journald.conf.d", 0755); err != nil {
		return err
	}
	cmd := exec.Command("systemctl", "restart", "systemd-journald")
	return cmd.Run()
}
