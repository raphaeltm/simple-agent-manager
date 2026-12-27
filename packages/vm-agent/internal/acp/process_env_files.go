package acp

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
)

// samEnvFiles are the paths inside the devcontainer where SAM and project
// environment variables are persisted during bootstrap. Both files use
// POSIX single-quoting via shellSingleQuote() — values are written as
// 'value' with embedded single-quotes escaped as '"'"'.
//
// Both are parsed by parseEnvExportLines which handles both quoting styles.
const samPlatformEnvFile = "/etc/sam/env"

var samEnvFiles = []string{
	samPlatformEnvFile,     // SAM platform vars (SAM_WORKSPACE_ID, etc.) — single-quoted
	"/etc/sam/project-env", // Project-specific vars configured by the user — single-quoted
}

// ReadContainerEnvFiles reads SAM env files from inside the container and
// returns parsed KEY=value pairs. The files contain shell `export KEY="value"`
// lines written during bootstrap. Missing files are silently skipped.
func ReadContainerEnvFiles(ctx context.Context, containerID string) []string {
	return readContainerEnvFiles(ctx, containerID, samEnvFiles, DefaultDockerExecutable)
}

func readContainerEnvFiles(ctx context.Context, containerID string, paths []string, dockerExecutable string) []string {
	var result []string
	for _, path := range paths {
		cmd := exec.CommandContext(ctx, dockerExecutable, "exec", containerID, "cat", path)
		output, err := cmd.Output()
		if err != nil {
			continue
		}
		result = append(result, parseEnvExportLines(string(output))...)
	}
	return result
}

// parseEnvExportLines parses shell `export KEY="value"` and `export KEY='value'`
// lines into KEY=value pairs. Single-quoted values are unescaped by reversing
// the shellSingleQuote() encoding (replacing `'"'"'` back to `'`).
func parseEnvExportLines(content string) []string {
	var result []string
	for _, line := range strings.Split(content, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		// Strip "export " prefix
		line = strings.TrimPrefix(line, "export ")
		// Parse KEY="value", KEY='value', or KEY=value
		eqIdx := strings.Index(line, "=")
		if eqIdx <= 0 {
			continue
		}
		key := line[:eqIdx]
		value := line[eqIdx+1:]
		// Unquote if surrounded by double quotes
		if len(value) >= 2 && value[0] == '"' && value[len(value)-1] == '"' {
			value = value[1 : len(value)-1]
		} else if len(value) >= 2 && value[0] == '\'' && value[len(value)-1] == '\'' {
			// Unquote single-quoted values and reverse shellSingleQuote() escaping:
			// shellSingleQuote() replaces ' with '"'"', so we reverse that here.
			value = value[1 : len(value)-1]
			value = strings.ReplaceAll(value, "'\"'\"'", "'")
		}
		result = append(result, key+"="+value)
	}
	return result
}

// secretEnvNames are well-known secret environment variable names that must
// not appear in docker exec command-line arguments (visible in /proc/*/cmdline).
var secretEnvNames = map[string]bool{
	"ANTHROPIC_API_KEY":       true,
	"ANTHROPIC_AUTH_TOKEN":    true,
	"CLAUDE_CODE_OAUTH_TOKEN": true,
	"OPENAI_API_KEY":          true,
	"GH_TOKEN":                true,
	"GEMINI_API_KEY":          true,
	"MISTRAL_API_KEY":         true,
	"OPENCODE_CONFIG_CONTENT": true,
	"OPENCODE_API_KEY":        true,
}

// secretEnvSubstrings are substrings in env var names that indicate a secret.
var secretEnvSubstrings = []string{"_KEY", "_TOKEN", "_SECRET"}

// isSecretEnvVar returns true if the KEY=VALUE entry contains a secret that
// should not be exposed in command-line arguments.
func isSecretEnvVar(entry string) bool {
	eqIdx := strings.Index(entry, "=")
	if eqIdx <= 0 {
		return false
	}
	name := entry[:eqIdx]
	if secretEnvNames[name] {
		return true
	}
	upper := strings.ToUpper(name)
	for _, sub := range secretEnvSubstrings {
		if strings.Contains(upper, sub) {
			return true
		}
	}
	return false
}

// envFileDir is the directory used for temporary env files. /dev/shm is a
// tmpfs on Linux — files never hit disk. Overridable in tests.
var envFileDir = "/dev/shm"

// writeSecretEnvFile writes secret env vars to a temp file suitable for
// docker exec --env-file. Returns the file path, or an error.
func writeSecretEnvFile(secrets []string) (string, error) {
	// CreateTemp exclusively creates a new 0600 file, including in shared tmpfs.
	file, err := os.CreateTemp(envFileDir, "sam-env-")
	if err != nil {
		return "", fmt.Errorf("failed to create env file: %w", err)
	}
	filePath := file.Name()
	if _, err := file.WriteString(strings.Join(secrets, "\n") + "\n"); err != nil {
		_ = file.Close()
		_ = os.Remove(filePath)
		return "", fmt.Errorf("failed to write env file: %w", err)
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(filePath)
		return "", fmt.Errorf("failed to close env file: %w", err)
	}
	return filePath, nil
}

// hasEnvVar checks whether a KEY=value list contains a non-empty value for key.
func hasEnvVar(envVars []string, key string) bool {
	prefix := key + "="
	for _, entry := range envVars {
		if strings.HasPrefix(entry, prefix) && len(entry) > len(prefix) {
			return true
		}
	}
	return false
}
