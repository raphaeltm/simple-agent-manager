package acp

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log/slog"
	"os/exec"
	"path"
	"strings"
)

// agentCredential holds the credential and its type returned from the control plane.
type agentCredential struct {
	credential           string
	credentialKind       string // "api-key" or "oauth-token"
	credentialSource     string
	credentialReference  string
	credentialGeneration int64
	credentialProvider   string
	providerMode         string
	// AI proxy fields (set for claude-code/openai-codex when the AI proxy is
	// enabled and the user has no dedicated agent key). OpenCode is always
	// bring-your-own-key and never uses these.
	inferenceConfig *inferenceConfig
	// codexRefreshURL is where this start's Codex process renews its subscription sign-in: the
	// chat's local listener. Set only by prepareAIRoute; empty means SAM's own address.
	codexRefreshURL string
}

// inferenceConfig holds platform AI proxy configuration returned by the control plane
// when the user has no dedicated agent credential and the AI proxy is enabled.
type inferenceConfig struct {
	Provider     string `json:"provider"`     // e.g. "openai-compatible"
	BaseURL      string `json:"baseURL"`      // e.g. "https://api.example.com/ai/v1"
	Model        string `json:"model"`        // e.g. "@cf/qwen/qwen3-30b-a3b-fp8"
	APIKeySource string `json:"apiKeySource"` // "callback-token" means use workspace callback token and replace {wstoken}
}

func byteReader(data []byte) io.ReadCloser {
	return io.NopCloser(bytes.NewReader(data))
}

// agentSettingsPayload holds per-user, per-agent settings from the control plane.
type agentSettingsPayload struct {
	Model            string `json:"model"`
	PermissionMode   string `json:"permissionMode"`
	Effort           string `json:"effort"`
	OpencodeProvider string `json:"opencodeProvider"`
	OpencodeBaseURL  string `json:"opencodeBaseUrl"`
}

// truncate limits a string to maxLen characters, appending "..." if truncated.
func truncate(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen] + "..."
}

// applyLineLimit applies Line and Limit parameters to file content for partial reads.
// Line is 1-based. Returns the selected portion of content.
func applyLineLimit(content string, line *int64, limit *int64) string {
	if line == nil && limit == nil {
		return content
	}
	lines := strings.Split(content, "\n")
	startLine := 0
	if line != nil && *line > 1 {
		if *line > int64(len(lines)) {
			return ""
		}
		startLine = int(*line - 1)
		if startLine >= len(lines) {
			return ""
		}
		lines = lines[startLine:]
	}
	if limit != nil && *limit > 0 && *limit < int64(len(lines)) {
		lines = lines[:*limit]
	}
	return strings.Join(lines, "\n")
}

// execInContainer runs a command inside a devcontainer and returns stdout.
// Uses docker exec with optional user flag.
func execInContainer(ctx context.Context, containerID, user, workDir string, args ...string) (stdout string, stderr string, err error) {
	dockerArgs := []string{"exec", "-i"}
	if user != "" {
		dockerArgs = append(dockerArgs, "-u", user)
	}
	if workDir != "" {
		dockerArgs = append(dockerArgs, "-w", workDir)
	}
	dockerArgs = append(dockerArgs, containerID)
	dockerArgs = append(dockerArgs, args...)

	cmd := exec.CommandContext(ctx, "docker", dockerArgs...)

	var stdoutBuf, stderrBuf bytes.Buffer
	cmd.Stdout = &stdoutBuf
	cmd.Stderr = &stderrBuf

	if err := cmd.Run(); err != nil {
		return "", strings.TrimSpace(stderrBuf.String()), fmt.Errorf("command failed: %w", err)
	}

	return stdoutBuf.String(), strings.TrimSpace(stderrBuf.String()), nil
}

// writeAuthFileToContainer writes credential content to a file inside a container.
// It creates the parent directory with 0700 permissions and the file with 0600.
// authFilePath is relative to the user's home directory (e.g. ".codex/auth.json").
// Content is streamed via stdin to avoid exposing secrets in process args or env.
func validateAuthFilePath(authFilePath string) error {
	// Prevent shell injection in the sh -c scripts used by the read/write helpers.
	if strings.ContainsAny(authFilePath, ";\"`'$\\") || strings.Contains(authFilePath, "..") {
		return fmt.Errorf("invalid authFilePath: %q", authFilePath)
	}
	return nil
}

func resolveContainerHomeDir(ctx context.Context, containerID, user string) (string, error) {
	// Method 1: Try getent passwd (most reliable in standard containers)
	username, stderr, err := execInContainer(ctx, containerID, user, "", "id", "-un")
	if err != nil {
		if stderr != "" {
			slog.Debug("Failed to get username for home dir resolution", "stderr", stderr)
		}
	} else {
		username = strings.TrimSpace(username)
		passwdEntry, stderr, err := execInContainer(
			ctx,
			containerID,
			user,
			"",
			"getent",
			"passwd",
			username,
		)
		if err == nil {
			fields := strings.Split(strings.TrimSpace(passwdEntry), ":")
			if len(fields) >= 6 && fields[5] != "" {
				slog.Debug("Resolved home directory via getent", "path", fields[5])
				return fields[5], nil
			}
		} else if stderr != "" {
			slog.Debug("getent failed while resolving home directory", "stderr", stderr)
		}
	}

	// Method 2: Try HOME environment variable
	home, stderr, err := execInContainer(ctx, containerID, user, "", "printenv", "HOME")
	if err == nil {
		trimmedHome := strings.TrimSpace(home)
		if trimmedHome != "" {
			slog.Debug("Resolved home directory via HOME environment variable", "path", trimmedHome)
			return trimmedHome, nil
		}
	} else if stderr != "" {
		slog.Debug("Failed to get HOME environment variable", "stderr", stderr)
	}

	// Method 3: Fallback to /root for minimal containers
	// This handles edge cases where neither getent nor HOME work
	slog.Warn("Failed to resolve container home directory via getent and HOME env, falling back to /root",
		"container", containerID,
		"user", user)
	return "/root", nil
}

// resolveAuthFileTargetPath resolves the absolute target path for a relative
// auth/config file inside a container. When the relative path starts with
// ".codex/" and the container has CODEX_HOME set, the file is placed under
// $CODEX_HOME instead of $HOME — this matches where the Codex CLI actually
// looks for its configuration.
func resolveAuthFileTargetPath(ctx context.Context, containerID, user, authFilePath string) (string, error) {
	// Check for CODEX_HOME override when the path targets the .codex directory.
	if strings.HasPrefix(authFilePath, ".codex/") || authFilePath == ".codex" {
		codexHome, _, err := execInContainer(ctx, containerID, user, "", "printenv", "CODEX_HOME")
		if err == nil {
			trimmed := strings.TrimSpace(codexHome)
			if trimmed != "" {
				// authFilePath is e.g. ".codex/auth.json" — strip the ".codex/" prefix
				// and join with CODEX_HOME to get the absolute path.
				rel := strings.TrimPrefix(authFilePath, ".codex/")
				if rel == ".codex" {
					rel = ""
				}
				target := path.Join(trimmed, rel)
				slog.Debug("Resolved auth file path via CODEX_HOME",
					"codexHome", trimmed,
					"authFilePath", authFilePath,
					"targetPath", target)
				return target, nil
			}
		}
	}

	// Default: resolve relative to the user's home directory.
	homeDir, err := resolveContainerHomeDir(ctx, containerID, user)
	if err != nil {
		slog.Warn("resolveContainerHomeDir returned error, falling back to /root",
			"error", err,
			"container", containerID,
			"user", user)
		homeDir = "/root"
	}
	return path.Join(homeDir, authFilePath), nil
}

func writeAuthFileToContainer(ctx context.Context, containerID, user, authFilePath, content string) error {
	if err := validateAuthFilePath(authFilePath); err != nil {
		return err
	}

	targetPath, err := resolveAuthFileTargetPath(ctx, containerID, user, authFilePath)
	if err != nil {
		return fmt.Errorf("resolve auth file target path: %w", err)
	}
	parentDir := path.Dir(targetPath)

	if _, stderr, err := execInContainer(ctx, containerID, user, "", "mkdir", "-p", parentDir); err != nil {
		if stderr != "" {
			return fmt.Errorf("create auth file parent dir: %w: %s", err, stderr)
		}
		return fmt.Errorf("create auth file parent dir: %w", err)
	}
	if _, stderr, err := execInContainer(ctx, containerID, user, "", "chmod", "700", parentDir); err != nil {
		if stderr != "" {
			return fmt.Errorf("chmod auth file parent dir: %w: %s", err, stderr)
		}
		return fmt.Errorf("chmod auth file parent dir: %w", err)
	}

	dockerArgs := []string{"exec", "-i"}
	if user != "" {
		dockerArgs = append(dockerArgs, "-u", user)
	}
	dockerArgs = append(dockerArgs, containerID, "tee", targetPath)

	cmd := exec.CommandContext(ctx, "docker", dockerArgs...)
	cmd.Stdin = strings.NewReader(content)
	cmd.Stdout = io.Discard

	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("write auth file content: %w: %s", err, strings.TrimSpace(stderr.String()))
	}

	if _, stderrText, err := execInContainer(ctx, containerID, user, "", "chmod", "600", targetPath); err != nil {
		if stderrText != "" {
			return fmt.Errorf("chmod auth file: %w: %s", err, stderrText)
		}
		return fmt.Errorf("chmod auth file: %w", err)
	}
	return nil
}

// readAuthFileFromContainer reads credential content from a file inside a container.
// authFilePath is relative to the user's home directory (e.g. ".codex/auth.json").
// Returns the file content, or an error if the file cannot be read.
// Output is capped at 1 MB to prevent memory exhaustion from unexpected content.
func readAuthFileFromContainer(ctx context.Context, containerID, user, authFilePath string) (string, error) {
	if err := validateAuthFilePath(authFilePath); err != nil {
		return "", err
	}

	targetPath, err := resolveAuthFileTargetPath(ctx, containerID, user, authFilePath)
	if err != nil {
		return "", fmt.Errorf("resolve auth file target path: %w", err)
	}

	dockerArgs := []string{"exec"}
	if user != "" {
		dockerArgs = append(dockerArgs, "-u", user)
	}
	dockerArgs = append(dockerArgs, containerID, "cat", targetPath)

	cmd := exec.CommandContext(ctx, "docker", dockerArgs...)

	// Cap output at 1 MB to guard against unexpectedly large files.
	const maxCredentialSize = 1 << 20 // 1 MB
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return "", fmt.Errorf("docker exec stdout pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return "", fmt.Errorf("docker exec start failed: %w", err)
	}
	var buf bytes.Buffer
	if _, err := io.Copy(&buf, io.LimitReader(stdout, maxCredentialSize)); err != nil {
		_ = cmd.Wait()
		return "", fmt.Errorf("docker exec read failed: %w", err)
	}
	if err := cmd.Wait(); err != nil {
		return "", fmt.Errorf("docker exec failed: %w", err)
	}
	return buf.String(), nil
}

// agentInstallGate serializes installs while letting cancelled/deadline-bound
// selections leave the queue without waiting for another install to finish.
