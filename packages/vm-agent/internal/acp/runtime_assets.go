package acp

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var runtimeEnvKeyPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

type RuntimeEnvVar struct {
	Key      string
	Value    string
	IsSecret bool
}

type RuntimeFile struct {
	Path     string
	Content  string
	IsSecret bool
}

type RuntimeAssets struct {
	NetworkAudit        bool
	NetworkAuditMaxRows int
	EnvVars             []RuntimeEnvVar
	Files               []RuntimeFile
}

type RuntimeAssetsProvider func(context.Context) (RuntimeAssets, error)

func appendRuntimeEnvVars(envVars []string, secretKeys map[string]bool, runtimeEnvVars []RuntimeEnvVar) ([]string, error) {
	for _, envVar := range runtimeEnvVars {
		key := strings.TrimSpace(envVar.Key)
		if !runtimeEnvKeyPattern.MatchString(key) {
			return envVars, fmt.Errorf("invalid runtime env var key %q", envVar.Key)
		}
		envVars = removeEnvVar(envVars, key)
		value := envVar.Value
		if envVar.IsSecret {
			value = managedSecretPlaceholder(key)
		}
		envVars = append(envVars, key+"="+value)
		if envVar.IsSecret {
			secretKeys[key] = true
		}
	}
	return envVars, nil
}

func applyStandaloneRuntimeFiles(workDir string, files []RuntimeFile) error {
	for _, file := range files {
		targetPath, err := resolveStandaloneRuntimeFilePath(workDir, file.Path)
		if err != nil {
			return err
		}
		mode := os.FileMode(0o644)
		if file.IsSecret {
			mode = 0o600
		}
		if err := writeRuntimeFile(targetPath, []byte(file.Content), mode); err != nil {
			return fmt.Errorf("failed to write runtime file %s: %w", sanitizedRuntimePath(file.Path), err)
		}
	}
	return nil
}

func resolveStandaloneRuntimeFilePath(workDir, rawPath string) (string, error) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return "", fmt.Errorf("runtime file path is required")
	}

	slashed := strings.ReplaceAll(trimmed, "\\", "/")
	for _, segment := range strings.Split(slashed, "/") {
		if segment == ".." {
			return "", fmt.Errorf("runtime file path must not contain dot-dot segments")
		}
	}

	normalized := filepath.Clean(trimmed)
	if normalized == "." {
		return "", fmt.Errorf("runtime file path must not be current directory")
	}
	if strings.HasPrefix(normalized, "~") && normalized != "~" && !strings.HasPrefix(normalized, "~/") {
		return "", fmt.Errorf("runtime file path has unsupported home-relative form")
	}
	if normalized == "~" {
		return "", fmt.Errorf("runtime file path must not be home directory")
	}

	if strings.HasPrefix(normalized, "~/") {
		home, err := os.UserHomeDir()
		if err != nil || strings.TrimSpace(home) == "" {
			return "", fmt.Errorf("failed to resolve home directory for runtime file")
		}
		return filepath.Join(home, strings.TrimPrefix(normalized, "~/")), nil
	}

	if filepath.IsAbs(normalized) {
		return normalized, nil
	}

	base := strings.TrimSpace(workDir)
	if base == "" {
		return "", fmt.Errorf("workspace workdir is required for relative runtime file path")
	}
	return filepath.Join(base, normalized), nil
}

func writeRuntimeFile(targetPath string, content []byte, mode os.FileMode) error {
	targetDir := filepath.Dir(targetPath)
	if err := os.MkdirAll(targetDir, 0o755); err != nil {
		return err
	}

	tmp, err := os.CreateTemp(targetDir, ".sam-runtime-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := tmp.Write(content); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		return err
	}
	cleanup = false
	return os.Chmod(targetPath, mode)
}

func sanitizedRuntimePath(path string) string {
	return strings.TrimSpace(path)
}

func managedSecretPlaceholder(key string) string {
	return "__SAM_SECRET_REQUIRES_EXEC_WITH_SECRETS__" + key + "__"
}

// Run after harness injection: separate auth files remain usable, but an env
// credential must never silently replace a managed protected name.
func protectManagedSecretEnv(env []string, keys map[string]bool) ([]string, error) {
	for key := range keys {
		expected := managedSecretPlaceholder(key)
		found := false
		for _, entry := range env {
			name, value, ok := strings.Cut(entry, "=")
			if ok && name == key {
				if value != expected {
					return nil, fmt.Errorf("managed secret %s conflicts with harness environment authentication; use a distinct managed name or an auth-file credential", key)
				}
				found = true
			}
		}
		if !found {
			env = append(env, key+"="+expected)
		}
	}
	return env, nil
}

func (h *SessionHost) resolveAgentEnvVars(ctx context.Context, containerID string) []string {
	var envVars []string
	if containerID != "" {
		dockerExecutable := DefaultDockerExecutable
		var configured string
		switch launcher := h.config.ProcessLauncher.(type) {
		case DockerExecLauncher:
			configured = launcher.DockerExecutable
		case *DockerExecLauncher:
			if launcher != nil {
				configured = launcher.DockerExecutable
			}
		}
		if filepath.IsAbs(configured) {
			dockerExecutable = configured
		}
		paths := samEnvFiles
		if h.config.RuntimeAssetsProvider != nil {
			// The live overlay owns project/profile/skill values. Reading their
			// bootstrap snapshot would resurrect deleted keys absent from that overlay.
			paths = []string{samPlatformEnvFile}
		}
		envVars = readContainerEnvFiles(ctx, containerID, paths, dockerExecutable)
	}
	envVars = mergeSAMEnvFallback(envVars, h.samEnvFallbackSnapshot())

	if h.config.GitHubProject {
		// SAM keeps no GitHub token in the agent's environment. The placeholder
		// tells whoever reads GH_TOKEN that exec_with_secrets supplies one. A
		// GH_TOKEN variable of the project, profile or skill replaces it when the
		// runtime assets are applied.
		envVars = append(removeEnvVar(envVars, "GH_TOKEN"), "GH_TOKEN="+managedSecretPlaceholder("GH_TOKEN"))
	}
	return envVars
}

func removeEnvVar(envVars []string, key string) []string {
	prefix := key + "="
	filtered := envVars[:0]
	for _, entry := range envVars {
		if !strings.HasPrefix(entry, prefix) {
			filtered = append(filtered, entry)
		}
	}
	return filtered
}
