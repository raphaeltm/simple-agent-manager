package acp

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"runtime"
	"strings"
)

type agentCommandInfo struct {
	command       string
	args          []string
	envVarName    string
	installCmd    string // shell command to run if binary is missing (npm, pip, etc.)
	isNpmBased    bool   // true for agents installed via npm; controls prerequisite injection and cleanup
	validationCmd string // optional shell check for underlying companion CLI/version requirements
	// portablePackages are the npm packages installCmd installs, set only when the installed files
	// work in any glibc container, so that this VM can keep a copy (npmAgentCopy).
	portablePackages []string
	verifyOnly       bool   // explicit staged release: fail closed instead of installing stock packages
	injectionMode    string // "env" (default) or "auth-file" — how the credential is injected
	authFilePath     string // relative to home dir, e.g. ".codex/auth.json" (only when injectionMode == "auth-file")
}

// getAgentCommandInfo returns the ACP command, args, env var name, and install command for a given agent type.
// These match the agent catalog defined in packages/shared/src/agents.ts.
// The credentialKind parameter determines which environment variable to use for Claude Code.
func getAgentCommandInfo(agentType string, credentialKind string) agentCommandInfo {
	switch agentType {
	case "claude-code":
		if credentialKind == "oauth-token" {
			return agentCommandInfo{
				command:          "claude-agent-acp",
				envVarName:       "CLAUDE_CODE_OAUTH_TOKEN",
				installCmd:       claudeCodeInstallCommand,
				isNpmBased:       true,
				validationCmd:    claudeCodeVersionCheckCommand(),
				portablePackages: claudePackages,
			}
		}
		return agentCommandInfo{
			command:          "claude-agent-acp",
			envVarName:       "ANTHROPIC_API_KEY",
			installCmd:       claudeCodeInstallCommand,
			isNpmBased:       true,
			validationCmd:    claudeCodeVersionCheckCommand(),
			portablePackages: claudePackages,
		}
	case "openai-codex":
		// Sandbox and approval overrides are injected through CODEX_CONFIG by
		// writeCodexStartupConfig. codex-acp (verified through 2.1.1) does not parse Codex CLI -c
		// arguments; its supported config channel is CODEX_CONFIG JSON, which it
		// forwards to every app-server thread (including spawned subagents).
		if credentialKind == "oauth-token" {
			return agentCommandInfo{
				command:          "codex-acp",
				args:             nil,
				envVarName:       "",
				installCmd:       codexACPInstallCommand,
				isNpmBased:       true,
				validationCmd:    codexVersionCheckCommand(),
				portablePackages: codexPackages,
				injectionMode:    "auth-file",
				authFilePath:     ".codex/auth.json",
			}
		}
		return agentCommandInfo{
			command:          "codex-acp",
			envVarName:       "OPENAI_API_KEY",
			installCmd:       codexACPInstallCommand,
			isNpmBased:       true,
			validationCmd:    codexVersionCheckCommand(),
			portablePackages: codexPackages,
		}
	case "google-gemini":
		return agentCommandInfo{
			command:       "gemini",
			args:          []string{"--acp"},
			envVarName:    "GEMINI_API_KEY",
			installCmd:    "npm install -g " + geminiInstallPackage,
			validationCmd: versionCheckCommand("gemini", strings.TrimPrefix(geminiInstallPackage, "@google/gemini-cli@")),
			isNpmBased:    true,
		}
	case "google-antigravity":
		return agentCommandInfo{
			command:       "agy-acp",
			args:          antigravityArgsOn(runtime.GOOS),
			envVarName:    "GEMINI_API_KEY",
			installCmd:    antigravityInstallScript,
			validationCmd: antigravityVersionCheckCommand(),
		}
	case "mistral-vibe":
		return agentCommandInfo{
			command:       "vibe-acp",
			envVarName:    "MISTRAL_API_KEY",
			validationCmd: versionCheckCommand("vibe-acp", "vibe-acp "+strings.TrimPrefix(vibeInstallPackage, "mistral-vibe==")),
			installCmd:    uvInstallScript + "uv tool install " + vibeInstallPackage + " --python 3.12 --quiet\n",
		}
	case "opencode":
		return agentCommandInfo{
			command:       "opencode",
			args:          []string{"acp"},
			envVarName:    "OPENCODE_API_KEY",
			installCmd:    opencodeInstallScript,
			validationCmd: versionCheckCommand("opencode", "opencode v"+opencodeVersionOn(runtime.GOOS)),
			injectionMode: "",
			authFilePath:  "",
		}
	case "amp":
		return agentCommandInfo{
			command:       "acp-amp",
			args:          []string{"run"},
			envVarName:    "AMP_API_KEY",
			validationCmd: versionCheckCommand("amp", strings.TrimPrefix(ampCLIInstallPackage, "@ampcode/cli@")) + " && " + ampPatchCheck,
			// Fresh files each time: our corrections change the installed ones, and uv links those to its cache.
			installCmd: uvInstallScript + `uv tool install --reinstall --no-cache acp-amp==0.1.3 --with agent-client-protocol==0.7.1 --with amp-sdk==0.1.2 --with pydantic==2.12.5 --with pydantic-core==2.41.5 --with annotated-types==0.7.0 --with typing-inspection==0.4.2 --with typing-extensions==4.15.0 --python 3.12 --quiet
npm install -g ` + ampCLIInstallPackage + "\n" + ampPatchCommand, // isNpmBased must be true because installCmd chains `npm install -g @ampcode/cli@0.0.1790261352-g2ab14a`
			// after the uv install. The Node.js bootstrap preamble ensures npm is available
			// inside devcontainers that don't ship with Node.js pre-installed.
			isNpmBased:    true,
			injectionMode: "",
			authFilePath:  "",
		}
	default:
		return agentCommandInfo{
			command:    agentType,
			envVarName: "API_KEY",
		}
	}
}

// getModelEnvVar returns the environment variable name used to set the model
// for a given agent type. Returns empty string if no model env var is known.
func getModelEnvVar(agentType string) string {
	switch agentType {
	case "claude-code":
		return "ANTHROPIC_MODEL"
	case "openai-codex":
		return "OPENAI_MODEL"
	case "google-gemini":
		return "GEMINI_MODEL"
	case "mistral-vibe":
		// NOTE: startAgent handles mistral-vibe specially — it writes a
		// ~/.vibe/config.toml and sets VIBE_ACTIVE_MODEL unconditionally,
		// bypassing the generic getModelEnvVar path. This entry is retained
		// for completeness and potential external callers.
		return "VIBE_ACTIVE_MODEL"
	case "opencode":
		// Model is set via OPENCODE_CONFIG_CONTENT env var, not a standalone model env var.
		return ""
	default:
		return ""
	}
}

// getAgentExtraEnvVars returns additional environment variables required by
// specific agent types. These are always injected regardless of user settings.
func getAgentExtraEnvVars(agentType string) []string {
	switch agentType {
	case "claude-code":
		// Run the companion Claude Code CLI that claudeCodeVersionCheckCommand
		// verifies (claudeCodeInstallPackage), not the copy bundled in the ACP
		// adapter's Agent SDK, which trails new Claude Code releases. New models
		// name a minimum Claude Code version; the bundled copy once ran a model
		// the checked CLI supported and failed every turn. The adapter resolves
		// the name through PATH, where the installed-check found it. Updates stay
		// off so the running CLI is the pinned one the check accepted.
		return []string{claudeCodeExecutableEnv + "=claude", "DISABLE_AUTOUPDATER=1"}
	case "mistral-vibe":
		// vibe-acp v2.4.2 sends empty client_name and client_version in API
		// request metadata when running in ACP (headless) mode. Mistral's API
		// validates that metadata values are non-empty, rejecting all requests.
		// Inject these via VIBE_-prefixed env vars to work around the upstream bug.
		return []string{
			"VIBE_CLIENT_NAME=sam",
			"VIBE_CLIENT_VERSION=1.0.1",
			"PYTHONUNBUFFERED=1",
		}
	case "amp":
		// AMP_DEBUG makes amp_sdk print the full CLI command to stderr (core.py),
		// which monitorStderr captures. PYTHONUNBUFFERED ensures immediate output.
		return []string{
			"AMP_DEBUG=1",
			"PYTHONUNBUFFERED=1",
		}
	default:
		return nil
	}
}

// tomlEscapeBasicString escapes a string for use inside a TOML basic string
// (double-quoted). Backslashes must be escaped first, then double quotes.
func tomlEscapeBasicString(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	return s
}

func normalizeAgentEffort(effort string) string {
	trimmed := strings.TrimSpace(effort)
	switch trimmed {
	case "low", "medium", "high", "xhigh", "max":
		return trimmed
	default:
		return ""
	}
}

// Default values for OpenCode provider configuration.
// Each has an env-var override so operators can change them without rebuilding the binary.
const (
	DefaultOpencodeProvider          = "opencode-zen"
	DefaultOpencodeModel             = "opencode/claude-sonnet-4-6"
	DefaultOpencodeGoModel           = "opencode-go/glm-5.2"
	DefaultCompatibleFallbackBaseURL = "http://localhost:11434/v1"
)

// stripCFPrefix removes the "@cf/" prefix from Workers AI model IDs.
// OpenCode's model resolver treats "@cf/" as a provider prefix, causing
// ProviderModelNotFoundError. The AI proxy re-adds @cf/ server-side.
func stripCFPrefix(model string) string {
	return strings.TrimPrefix(model, "@cf/")
}

func getOpencodeDefault(envKey, fallback string) string {
	if v := os.Getenv(envKey); v != "" {
		return v
	}
	return fallback
}

func normalizeOpencodeProvider(provider string) string {
	switch provider {
	case "opencode-zen", "opencode-go", "custom":
		return provider
	default:
		return DefaultOpencodeProvider
	}
}

func resolveOpencodeDefaultModel(provider string) string {
	switch provider {
	case "opencode-go":
		return getOpencodeDefault("OPENCODE_GO_DEFAULT_MODEL", DefaultOpencodeGoModel)
	default:
		return getOpencodeDefault("OPENCODE_DEFAULT_MODEL", DefaultOpencodeModel)
	}
}

func resolveOpencodeModel(provider string, settings *agentSettingsPayload) string {
	if settings != nil && settings.Model != "" {
		return settings.Model
	}
	return resolveOpencodeDefaultModel(provider)
}

// buildOpencodeConfig creates the OPENCODE_CONFIG_CONTENT JSON structure
// based on the provider selected in agent settings.
//
// OpenCode requires custom (non-built-in) providers to include:
//   - "npm": the legacy AI SDK package name (v2 maps it to a bundled native provider)
//   - "models": a map registering model aliases so OpenCode recognises them
//   - model field: formatted as "providerID/modelAlias"
//
// Built-in providers (OpenCode Zen, OpenCode Go) have pre-registered models
// reached purely by model namespace and need only OPENCODE_API_KEY — no
// provider block. Only "custom" (bring-your-own OpenAI-compatible endpoint)
// needs the npm/models keys plus a baseURL.
func buildOpencodeConfig(settings *agentSettingsPayload) map[string]interface{} {
	provider := DefaultOpencodeProvider

	if settings != nil && settings.OpencodeProvider != "" {
		provider = settings.OpencodeProvider
	}
	provider = normalizeOpencodeProvider(provider)
	model := resolveOpencodeModel(provider, settings)

	slog.Debug("buildOpencodeConfig: input",
		"provider", provider,
		"rawModel", model)

	// Strip @cf/ prefix from Workers AI model IDs for custom providers.
	model = stripCFPrefix(model)

	slog.Debug("buildOpencodeConfig: after stripCFPrefix",
		"model", model,
		"provider", provider)

	config := map[string]interface{}{}

	switch provider {
	case "opencode-zen", "opencode-go":
		config["model"] = model
	case "custom":
		baseURL := getOpencodeDefault("OPENCODE_COMPATIBLE_DEFAULT_BASE_URL", DefaultCompatibleFallbackBaseURL)
		if settings != nil && settings.OpencodeBaseURL != "" {
			baseURL = settings.OpencodeBaseURL
		}
		modelAlias := sanitizeModelAlias(model)
		config["model"] = "custom/" + modelAlias
		config["provider"] = map[string]interface{}{
			"custom": map[string]interface{}{
				"npm":  "@ai-sdk/openai-compatible",
				"name": "Custom Provider",
				"options": map[string]interface{}{
					"baseURL": baseURL,
					"apiKey":  "{env:OPENCODE_API_KEY}",
				},
				"models": map[string]interface{}{
					modelAlias: map[string]interface{}{
						"name": model,
					},
				},
			},
		}
	default:
		// Unknown provider — fail closed to the Zen default (model-only config).
		config["model"] = model
	}

	return config
}

// sanitizeModelAlias creates a clean model alias from a full model ID.
// Strips provider prefixes (e.g. "meta/llama-4" → "llama-4") and replaces
// characters that could break JSON or OpenCode's provider/model split.
func sanitizeModelAlias(model string) string {
	// If model has a provider prefix like "meta/llama-4-scout", take the last segment.
	// The provider prefix conflicts with OpenCode's "providerID/modelAlias" format.
	if idx := strings.LastIndex(model, "/"); idx >= 0 {
		model = model[idx+1:]
	}
	return model
}

// readOptionalFileFromContainer reads a file inside a container if it exists,
// returning an empty string when the file is absent.
func readOptionalFileFromContainer(ctx context.Context, containerID, user, filePath string) (string, error) {
	if strings.ContainsAny(filePath, ";\"`'$\\") || strings.Contains(filePath, "..") {
		return "", fmt.Errorf("invalid filePath: %q", filePath)
	}

	targetPath, err := resolveAuthFileTargetPath(ctx, containerID, user, filePath)
	if err != nil {
		return "", fmt.Errorf("resolve file target path: %w", err)
	}

	// Check if file exists first
	dockerArgs := []string{"exec"}
	if user != "" {
		dockerArgs = append(dockerArgs, "-u", user)
	}
	dockerArgs = append(dockerArgs, containerID, "test", "-f", targetPath)

	cmd := exec.CommandContext(ctx, "docker", dockerArgs...)
	if err := cmd.Run(); err != nil {
		// File doesn't exist, return empty string
		return "", nil
	}

	// File exists, read its content
	dockerArgs = dockerArgs[:len(dockerArgs)-3] // Remove "test", "-f", targetPath
	dockerArgs = append(dockerArgs, "cat", targetPath)

	cmd = exec.CommandContext(ctx, "docker", dockerArgs...)
	const maxFileSize = 1 << 20 // 1 MB
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return "", fmt.Errorf("docker exec stdout pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return "", fmt.Errorf("docker exec start failed: %w", err)
	}
	var buf bytes.Buffer
	if _, err := io.Copy(&buf, io.LimitReader(stdout, maxFileSize)); err != nil {
		_ = cmd.Wait()
		return "", fmt.Errorf("docker exec read failed: %w", err)
	}
	if err := cmd.Wait(); err != nil {
		return "", fmt.Errorf("docker exec failed: %w", err)
	}
	return buf.String(), nil
}
