package deploy

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

func (e *Engine) reloadCaddy(ctx context.Context, releaseCaddyfile string) error {
	content, err := os.ReadFile(releaseCaddyfile)
	if err != nil {
		return fmt.Errorf("read release Caddy snippet: %w", err)
	}
	sitesDir := filepath.Join(filepath.Dir(e.cfg.CaddyfilePath), "sites")
	if err := os.MkdirAll(sitesDir, 0755); err != nil {
		return fmt.Errorf("create caddy sites dir: %w", err)
	}
	root := GenerateRootCaddyfile(e.rootCaddyfileOptions())
	if err := writeFileAtomic(e.cfg.CaddyfilePath, root, 0644); err != nil {
		return fmt.Errorf("write root Caddyfile: %w", err)
	}
	snippetPath := filepath.Join(sitesDir, SafeEnvironmentFilePart(e.cfg.EnvironmentID)+".caddy")
	if err := writeFileAtomic(snippetPath, string(content), 0644); err != nil {
		return fmt.Errorf("write active Caddy snippet: %w", err)
	}

	return e.reloadActiveCaddyConfig(ctx)
}

func (e *Engine) clearActiveCaddySnippet(ctx context.Context) error {
	snippetPath := e.activeSnippetPath()
	if err := os.Remove(snippetPath); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("remove active Caddy snippet: %w", err)
	}

	root := GenerateRootCaddyfile(e.rootCaddyfileOptions())
	if err := writeFileAtomic(e.cfg.CaddyfilePath, root, 0644); err != nil {
		return fmt.Errorf("write root Caddyfile: %w", err)
	}
	return e.reloadActiveCaddyConfig(ctx)
}

func (e *Engine) reloadActiveCaddyConfig(ctx context.Context) error {
	parts := strings.Fields(e.cfg.CaddyReloadCmd)
	if len(parts) == 0 {
		return fmt.Errorf("empty caddy reload command")
	}
	for i, part := range parts {
		parts[i] = strings.ReplaceAll(part, "{config}", e.cfg.CaddyfilePath)
	}
	if err := e.waitForReloadCommand(ctx, parts[0]); err != nil {
		return err
	}

	cmd := exec.CommandContext(ctx, parts[0], parts[1:]...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		if isCaddyAdminUnavailable(stderr.String()) {
			if restartErr := e.restartCaddy(ctx); restartErr != nil {
				return fmt.Errorf("%s: %w (stderr: %s; restart failed: %v)", e.cfg.CaddyReloadCmd, err, stderr.String(), restartErr)
			}
			return nil
		}
		return fmt.Errorf("%s: %w (stderr: %s)", e.cfg.CaddyReloadCmd, err, stderr.String())
	}
	return nil
}

func (e *Engine) restartCaddy(ctx context.Context) error {
	parts := strings.Fields(e.cfg.CaddyRestartCmd)
	if len(parts) == 0 {
		return fmt.Errorf("empty caddy restart command")
	}
	cmd := exec.CommandContext(ctx, parts[0], parts[1:]...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%s: %w (stderr: %s)", e.cfg.CaddyRestartCmd, err, stderr.String())
	}
	return nil
}

func isCaddyAdminUnavailable(stderr string) bool {
	return strings.Contains(stderr, "localhost:2019/load") && strings.Contains(stderr, "connection refused")
}

func (e *Engine) waitForReloadCommand(ctx context.Context, command string) error {
	if _, err := exec.LookPath(command); err == nil {
		return nil
	}

	deadline := time.NewTimer(e.cfg.CaddyReadyTimeout)
	defer deadline.Stop()
	ticker := time.NewTicker(e.cfg.CaddyReadyInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return fmt.Errorf("caddy reload command %q not available before context deadline: %w", command, ctx.Err())
		case <-deadline.C:
			return fmt.Errorf("caddy reload command %q not available after %s", command, e.cfg.CaddyReadyTimeout)
		case <-ticker.C:
			if _, err := exec.LookPath(command); err == nil {
				return nil
			}
		}
	}
}
