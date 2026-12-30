package provision

import (
	"context"
	"fmt"
	"log/slog"
	"os/exec"
)

// Root's Docker daemon: install, restart and its metadata block service. A node created
// for rootless Docker uses provision_rootless.go instead.

func installDocker(ctx context.Context) error {
	// Check if already installed
	if _, err := exec.LookPath("docker"); err == nil {
		slog.Info("Docker already installed")
		// Just make sure it's running
		_ = runCommand(ctx, "systemctl", "enable", "docker")
		_ = runCommand(ctx, "systemctl", "start", "docker")
		return nil
	}

	if err := runShell(ctx, "DEBIAN_FRONTEND=noninteractive apt-get update -qq && "+
		"DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io docker-compose"); err != nil {
		return fmt.Errorf("docker install failed: %w", err)
	}

	if err := runCommand(ctx, "systemctl", "enable", "docker"); err != nil {
		return fmt.Errorf("docker enable failed: %w", err)
	}
	if err := runCommand(ctx, "systemctl", "start", "docker"); err != nil {
		return fmt.Errorf("docker start failed: %w", err)
	}

	// Add workspace user to docker group
	_ = runCommand(ctx, "usermod", "-aG", "docker", "workspace")

	return nil
}

func restartDocker(ctx context.Context) error {
	return runCommand(ctx, "systemctl", "restart", "docker")
}

func enableMetadataBlock(ctx context.Context) error {
	if err := runCommand(ctx, "systemctl", "daemon-reload"); err != nil {
		return err
	}
	return runCommand(ctx, "systemctl", "enable", "--now", "sam-metadata-block.service")
}
