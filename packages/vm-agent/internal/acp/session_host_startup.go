package acp

import (
	"context"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"
)

// --- Internal: agent lifecycle (extracted from Gateway) ---

// startAgent spawns the agent process and sets up the ACP connection.
// Must hold h.mu when calling.
func (h *SessionHost) startAgent(ctx context.Context, agentType string, cred *agentCredential, settings *agentSettingsPayload, previousAcpSessionID string) error {
	return h.startAgentWithSessionMode(ctx, agentType, cred, settings, previousAcpSessionID, false)
}

func (h *SessionHost) startAgentForCrashRecovery(ctx context.Context, agentType string, cred *agentCredential, settings *agentSettingsPayload, previousAcpSessionID string) error {
	return h.startAgentWithSessionMode(ctx, agentType, cred, settings, previousAcpSessionID, true)
}

func (h *SessionHost) startAgentWithSessionMode(ctx context.Context, agentType string, cred *agentCredential, settings *agentSettingsPayload, previousAcpSessionID string, requireLoadSession bool) error {
	h.stateFailure.Store(nil)
	if h.preservationFenced {
		return fmt.Errorf("agent startup is fenced for workspace preservation")
	}
	startup, err := h.prepareAgentStartup(ctx, agentType, cred, settings)
	if err != nil {
		return err
	}
	// Crash recovery and reconnect also pass here. Recheck the exact candidate
	// before every process start; never substitute the stock npm pin on failure.
	if startup.info.verifyOnly {
		if err := h.ensureAgentInstalled(ctx, startup.info); err != nil {
			return err
		}
	}
	h.prepareSamToolsProxy(ctx, startup.containerID)
	startup.envVars = h.withSamToolsURLEnv(startup.envVars)
	startup.envVars = h.withLocalRoutesUnproxied(ctx, startup.containerID, startup.envVars)
	if err := h.writeAgentStartupConfig(ctx, agentType, startup.cred, startup); err != nil {
		return err
	}
	if err := h.prepareAgentStateCheck(ctx, agentType, startup); err != nil {
		return err
	}

	process, err := h.startAgentProcess(startup)
	if err != nil {
		return fmt.Errorf("failed to start agent process: %w", err)
	}

	h.process = process
	h.stateProbeExitedProcess = nil
	h.stateProbeExitIntentional = false
	h.secretExecContainerID = startup.containerID
	h.attachACPConnection(process, agentType)
	go h.monitorStderr(process)
	// The monitor OUTLIVES this call. It restarts the agent after a crash or an
	// intentional prompt-cancel process stop — minutes or hours later. `ctx`
	// belongs to whatever drove THIS startup: an HTTP snapshot-restore request
	// (server.handleRestoreAgentSession -> RestoreAgent) or a viewer WebSocket
	// connection (Gateway.handleMessage -> SelectAgent). Both are cancelled as
	// soon as that request/connection ends, so capturing `ctx` here means every
	// later restart runs its container exec, auth-file write and ACP handshake
	// under an already-cancelled context and fails with "context canceled",
	// leaving the host in HostError with no usable agent. Hand the monitor the
	// host's own lifecycle context, which only Stop() cancels — and it takes no
	// context parameter at all, so there is no way to hand it this one.
	//
	// Startup I/O below deliberately KEEPS `ctx`: the initial attempt should
	// still abort when its own request is abandoned. Host lifetime and
	// startup-attempt lifetime are separate on purpose.
	go h.monitorProcessExit(process, agentType, cred, startup.settings)

	return h.establishACPSession(ctx, agentType, startup.settings, previousAcpSessionID, requireLoadSession)
}

type agentStartup struct {
	networkAudit networkAuditSettings
	containerID  string
	// cred is the credential as the agent process gets it: the one SAM returned, or its copy pointed
	// at the local AI route (prepareAIRoute). Restarts begin from the original again.
	cred         *agentCredential
	info         agentCommandInfo
	envVars      []string
	secretEnvKey map[string]bool
	settings     *agentSettingsPayload
}

func (h *SessionHost) prepareAgentStartup(ctx context.Context, agentType string, cred *agentCredential, settings *agentSettingsPayload) (*agentStartup, error) {
	var containerID string
	var err error
	if h.config.ContainerResolver != nil {
		containerID, err = h.config.ContainerResolver()
		if err != nil {
			return nil, fmt.Errorf("failed to discover devcontainer: %w", err)
		}
	}

	info := getAgentCommandInfo(agentType, cred.credentialKind)
	selector, err := h.resolveCodexC2Selector(ctx, agentType)
	if err != nil {
		return nil, err
	}
	effectiveSelector, err := h.selectSessionCodexRuntime(agentType, selector)
	if err != nil {
		return nil, err
	}
	info, err = selectCodexC2Candidate(info, agentType, effectiveSelector)
	if err != nil {
		return nil, err
	}
	envVars := h.resolveAgentEnvVars(ctx, containerID)
	secretEnvKeys := make(map[string]bool)
	envVars, audit, err := h.applyRuntimeAssets(ctx, containerID, envVars, secretEnvKeys)
	if err != nil {
		return nil, err
	}
	// The marker selects SAM's process; the adapter and CLI do not need it.
	envVars = removeEnvVar(envVars, codexC2CandidateEnv)
	h.trackCredentialInjection(agentType, info, cred)

	// Before the credential reaches any environment: this start may replace it with a stand-in.
	cred, err = h.prepareAIRoute(ctx, containerID, agentType, cred)
	if err != nil {
		return nil, err
	}
	envVars, settings, err = h.injectAgentCredential(ctx, containerID, agentType, cred, settings, info, envVars)
	if err != nil {
		return nil, err
	}
	h.storeOpencodeUsageProbeKey(agentType, cred, settings)
	h.storeRunUsageModel(settings)
	envVars, settings = h.applyModelAndExtraEnv(agentType, settings, envVars)
	envVars, err = protectManagedSecretEnv(envVars, secretEnvKeys)
	if err != nil {
		return nil, err
	}
	h.applyPermissionMode(settings)

	return &agentStartup{
		containerID:  containerID,
		networkAudit: audit,
		cred:         cred,
		info:         info,
		envVars:      envVars,
		secretEnvKey: secretEnvKeys,
		settings:     settings,
	}, nil
}

func (h *SessionHost) applyRuntimeAssets(ctx context.Context, containerID string, envVars []string, secretEnvKeys map[string]bool) ([]string, networkAuditSettings, error) {
	// Fresh processes receive the current per-session ENV overlay, including on
	// an existing container. VM runtime FILES retain their bootstrap-only behavior.
	if h.config.RuntimeAssetsProvider == nil {
		return envVars, networkAuditSettings{}, nil
	}
	assets, err := h.config.RuntimeAssetsProvider(ctx)
	if err != nil {
		// Fail closed even in existing containers: their cached env may contain
		// legacy values or lack the current profile's protected names.
		return envVars, networkAuditSettings{}, fmt.Errorf("failed to fetch runtime assets: %w", err)
	}
	if containerID == "" {
		if err := applyStandaloneRuntimeFiles(h.config.ContainerWorkDir, assets.Files); err != nil {
			return envVars, networkAuditSettings{}, fmt.Errorf("failed to apply runtime files: %w", err)
		}
	}
	envVars, err = appendRuntimeEnvVars(envVars, secretEnvKeys, assets.EnvVars)
	return envVars, networkAuditSettings{enabled: assets.NetworkAudit, maxRows: assets.NetworkAuditMaxRows}, err
}

func (h *SessionHost) trackCredentialInjection(agentType string, info agentCommandInfo, cred *agentCredential) {
	h.credInjectionMode = info.injectionMode
	h.credAuthFilePath = info.authFilePath
	h.credKind = cred.credentialKind
	h.storeCredentialAttribution(agentType, cred)
}

func (h *SessionHost) injectAgentCredential(
	ctx context.Context,
	containerID string,
	agentType string,
	cred *agentCredential,
	settings *agentSettingsPayload,
	info agentCommandInfo,
	envVars []string,
) ([]string, *agentSettingsPayload, error) {
	if info.injectionMode == "auth-file" {
		envVars, err := h.injectAuthFileCredential(ctx, containerID, agentType, cred, info, envVars)
		return envVars, settings, err
	}
	if cred.inferenceConfig == nil {
		return append(envVars, fmt.Sprintf("%s=%s", credentialEnvVarName(agentType, settings, info), cred.credential)), settings, nil
	}

	switch cred.inferenceConfig.APIKeySource {
	case "user-credential":
		return h.injectPassthroughProxyCredential(agentType, cred, settings, envVars)
	case "callback-token":
		return h.injectPlatformProxyCredential(agentType, cred, settings, envVars)
	case aiRouteKeySource:
		return h.injectProxyCredential(agentType, cred, settings, envVars, "local AI route", cred.credential, "standInLen")
	default:
		return append(envVars, fmt.Sprintf("%s=%s", credentialEnvVarName(agentType, settings, info), cred.credential)), settings, nil
	}
}

func credentialEnvVarName(agentType string, settings *agentSettingsPayload, info agentCommandInfo) string {
	if agentType != "opencode" || settings == nil {
		return info.envVarName
	}
	switch settings.OpencodeProvider {
	case "opencode-zen", "opencode-go", "custom":
		return "OPENCODE_API_KEY"
	default:
		return info.envVarName
	}
}

func (h *SessionHost) injectAuthFileCredential(
	ctx context.Context,
	containerID string,
	agentType string,
	cred *agentCredential,
	info agentCommandInfo,
	envVars []string,
) ([]string, error) {
	if containerID == "" {
		path, err := resolveLocalAuthFileTargetPath(info.authFilePath)
		if err != nil {
			return envVars, fmt.Errorf("resolve local auth file target path: %w", err)
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return envVars, fmt.Errorf("failed to create auth file directory: %w", err)
		}
		if err := os.Chmod(filepath.Dir(path), 0o700); err != nil {
			return envVars, fmt.Errorf("failed to chmod auth file directory: %w", err)
		}
		if err := os.WriteFile(path, []byte(cred.credential), 0o600); err != nil {
			return envVars, fmt.Errorf("failed to write auth file: %w", err)
		}
		envVars = append(envVars, "NO_BROWSER=1")
		slog.Info("Injected auth file locally", "path", path)
		if refreshEnv, ok := h.codexRefreshProxyEnv(agentType, cred); ok {
			envVars = append(envVars, refreshEnv)
		}
		return envVars, nil
	}
	if err := writeAuthFileToContainer(ctx, containerID, h.config.ContainerUser, info.authFilePath, cred.credential); err != nil {
		return envVars, fmt.Errorf("failed to write auth file: %w", err)
	}
	envVars = append(envVars, "NO_BROWSER=1")
	slog.Info("Injected auth file into container", "path", info.authFilePath)

	if refreshEnv, ok := h.codexRefreshProxyEnv(agentType, cred); ok {
		envVars = append(envVars, refreshEnv)
		slog.Info("Injected Codex refresh proxy URL",
			"workspaceId", h.config.WorkspaceID,
			"sessionId", h.config.SessionID,
			"credentialKind", cred.credentialKind)
	}
	return envVars, nil
}

// codexRefreshEndpoint is SAM's address for renewing a Codex subscription sign-in. SAM keeps one
// shared sign-in per person and serializes its renewals there.
func (h *SessionHost) codexRefreshEndpoint() string {
	return strings.TrimSuffix(h.config.ControlPlaneURL, "/") + "/api/auth/codex-refresh"
}

func (h *SessionHost) codexRefreshProxyEnv(agentType string, cred *agentCredential) (string, bool) {
	if agentType != "openai-codex" || cred.credentialKind != "oauth-token" ||
		h.config.ControlPlaneURL == "" || h.callbackToken() == "" {
		return "", false
	}
	if cred.codexRefreshURL != "" {
		return "CODEX_REFRESH_TOKEN_URL_OVERRIDE=" + cred.codexRefreshURL, true
	}
	u, err := url.Parse(h.codexRefreshEndpoint())
	if err != nil {
		slog.Warn("Invalid ControlPlaneURL for Codex refresh proxy",
			"error", err, "workspaceId", h.config.WorkspaceID)
		return "", false
	}
	q := url.Values{}
	q.Set("token", h.callbackToken())
	u.RawQuery = q.Encode()
	return "CODEX_REFRESH_TOKEN_URL_OVERRIDE=" + u.String(), true
}

// resolveLocalAuthFileTargetPath resolves file-style agent credentials for
// standalone/cf-container sessions. The authFilePath contract is the same as
// writeAuthFileToContainer: paths are relative to the runtime user home
// directory, except Codex paths under .codex honor CODEX_HOME when present.
func resolveLocalAuthFileTargetPath(authFilePath string) (string, error) {
	if err := validateAuthFilePath(authFilePath); err != nil {
		return "", err
	}
	if strings.HasPrefix(authFilePath, ".codex/") || authFilePath == ".codex" {
		if codexHome := strings.TrimSpace(os.Getenv("CODEX_HOME")); codexHome != "" {
			rel := strings.TrimPrefix(authFilePath, ".codex/")
			if rel == ".codex" {
				rel = ""
			}
			return filepath.Join(codexHome, filepath.FromSlash(rel)), nil
		}
	}

	homeDir, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(homeDir) == "" {
		if fallback := strings.TrimSpace(os.Getenv("HOME")); fallback != "" {
			homeDir = fallback
		} else if err != nil {
			return "", fmt.Errorf("resolve user home dir: %w", err)
		} else {
			return "", fmt.Errorf("resolve user home dir: empty HOME")
		}
	}
	return filepath.Join(homeDir, filepath.FromSlash(authFilePath)), nil
}

func (h *SessionHost) injectPassthroughProxyCredential(
	agentType string,
	cred *agentCredential,
	settings *agentSettingsPayload,
	envVars []string,
) ([]string, *agentSettingsPayload, error) {
	return h.injectProxyCredential(agentType, cred, settings, envVars, "passthrough proxy", cred.credential, "credentialLen")
}

func (h *SessionHost) injectPlatformProxyCredential(
	agentType string,
	cred *agentCredential,
	settings *agentSettingsPayload,
	envVars []string,
) ([]string, *agentSettingsPayload, error) {
	return h.injectProxyCredential(agentType, cred, settings, envVars, "platform AI proxy", h.callbackToken(), "callbackTokenLen")
}

// injectProxyCredential is the shared implementation behind the passthrough and
// platform proxy credential injectors. They differ only in the label used for
// diagnostics, the credential value forwarded to the agent env, and the log
// field name that records the credential length.
func (h *SessionHost) injectProxyCredential(
	agentType string,
	cred *agentCredential,
	settings *agentSettingsPayload,
	envVars []string,
	label string,
	credential string,
	credLenKey string,
) ([]string, *agentSettingsPayload, error) {
	if h.callbackToken() == "" {
		return envVars, settings, fmt.Errorf("%s configured but CallbackToken is empty for workspace %s", label, h.config.WorkspaceID)
	}

	baseURL := h.proxyBaseURL(cred)
	descriptor, ok := proxyEnvDescriptorFor(agentType, cred.inferenceConfig.Provider)
	if !ok {
		return envVars, settings, fmt.Errorf("%s not supported for agent %q provider %q in workspace %s", label, agentType, cred.inferenceConfig.Provider, h.config.WorkspaceID)
	}
	envVars = appendProxyEnv(envVars, descriptor, baseURL, credential, cred.inferenceConfig.Model)
	slog.Info("Proxy credential injected",
		"label", label, "agentType", agentType, "provider", cred.inferenceConfig.Provider,
		"hasBaseURL", baseURL != "", "model", cred.inferenceConfig.Model,
		credLenKey, len(credential), "workspaceId", h.config.WorkspaceID)
	return envVars, settings, nil
}

func (h *SessionHost) proxyBaseURL(cred *agentCredential) string {
	if cred == nil || cred.inferenceConfig == nil {
		return ""
	}
	return strings.ReplaceAll(cred.inferenceConfig.BaseURL, "{wstoken}", h.callbackToken())
}

type proxyEnvDescriptor struct {
	baseURLEnv    string
	credentialEnv string
	modelEnv      string
}

var proxyEnvDescriptors = map[string]proxyEnvDescriptor{
	proxyEnvDescriptorKey("claude-code", "anthropic-passthrough"): {
		baseURLEnv:    "ANTHROPIC_BASE_URL",
		credentialEnv: "ANTHROPIC_API_KEY",
		modelEnv:      "ANTHROPIC_MODEL",
	},
	proxyEnvDescriptorKey("claude-code", "anthropic-proxy"): {
		baseURLEnv:    "ANTHROPIC_BASE_URL",
		credentialEnv: "ANTHROPIC_AUTH_TOKEN",
		modelEnv:      "ANTHROPIC_MODEL",
	},
	proxyEnvDescriptorKey("openai-codex", "openai-passthrough"): {
		baseURLEnv:    "OPENAI_BASE_URL",
		credentialEnv: "OPENAI_API_KEY",
		modelEnv:      "OPENAI_MODEL",
	},
	proxyEnvDescriptorKey("openai-codex", "openai-proxy"): {
		baseURLEnv:    "OPENAI_BASE_URL",
		credentialEnv: "OPENAI_API_KEY",
		modelEnv:      "OPENAI_MODEL",
	},
}

func proxyEnvDescriptorKey(agentType, provider string) string {
	return agentType + "\x00" + provider
}

func proxyEnvDescriptorFor(agentType, provider string) (proxyEnvDescriptor, bool) {
	descriptor, ok := proxyEnvDescriptors[proxyEnvDescriptorKey(agentType, provider)]
	return descriptor, ok
}

func appendProxyEnv(envVars []string, descriptor proxyEnvDescriptor, baseURL, credential, model string) []string {
	envVars = append(envVars, descriptor.baseURLEnv+"="+baseURL, descriptor.credentialEnv+"="+credential)
	if model != "" {
		envVars = append(envVars, descriptor.modelEnv+"="+model)
	}
	return envVars
}

func (h *SessionHost) applyModelAndExtraEnv(agentType string, settings *agentSettingsPayload, envVars []string) ([]string, *agentSettingsPayload) {
	if agentType == "mistral-vibe" {
		activeModel := resolveVibeActiveModel(settings)
		envVars = append(envVars, fmt.Sprintf("VIBE_ACTIVE_MODEL=%s", activeModel))
	} else if settings != nil && settings.Model != "" {
		if modelEnv := getModelEnvVar(agentType); modelEnv != "" {
			envVars = append(envVars, fmt.Sprintf("%s=%s", modelEnv, settings.Model))
			slog.Info("Agent model override", "envVar", modelEnv, "model", settings.Model)
		}
	}
	if agentType == "claude-code" && settings != nil {
		if effort := normalizeAgentEffort(settings.Effort); effort != "" {
			envVars = append(envVars, fmt.Sprintf("CLAUDE_CODE_EFFORT_LEVEL=%s", effort))
			slog.Info("Claude Code effort override", "effort", effort)
		}
	}
	// SAM's values replace any inherited from the profile or container env.
	for _, entry := range getAgentExtraEnvVars(agentType) {
		key, _, _ := strings.Cut(entry, "=")
		envVars = append(removeEnvVar(envVars, key), entry)
	}
	return envVars, settings
}

func (h *SessionHost) applyPermissionMode(settings *agentSettingsPayload) {
	if settings != nil && settings.PermissionMode != "" {
		h.permissionMode = settings.PermissionMode
	} else {
		h.permissionMode = "default"
	}
}

func (h *SessionHost) startAgentProcess(startup *agentStartup) (agentProcess, error) {
	if h.config.StartProcess != nil {
		return h.config.StartProcess(startup)
	}
	launcher := h.config.ProcessLauncher
	if launcher == nil {
		launcher = DockerExecLauncher{}
	}
	return h.launchObservedProcess(launcher, startup.networkAudit, ProcessConfig{
		ContainerID:   startup.containerID,
		ContainerUser: h.config.ContainerUser,
		AcpCommand:    startup.info.command,
		AcpArgs:       startup.info.args,
		EnvVars:       startup.envVars,
		SecretEnvKeys: startup.secretEnvKey,
		WorkDir:       h.config.ContainerWorkDir,
	})
}

func (h *SessionHost) attachACPConnection(process agentProcess, agentType string) {
	// startAgentWithSessionMode is called with h.mu held, so use the already
	// resolved agent type instead of re-entering AgentType's RWMutex.
	h.resetHarnessWorkForAgent(agentType)
	interactionGeneration := h.attachAcpInteractionGeneration()
	processedCh := make(chan struct{}, 1)
	attr, hasAttr := h.credentialAttributionSnapshot()
	client := &sessionHostClient{
		host:                  h,
		processedCh:           processedCh,
		usageAttribution:      attr,
		hasUsageAttribution:   hasAttr,
		interactionGeneration: interactionGeneration,
	}

	serializeTimeout := h.config.NotifSerializeTimeout
	if serializeTimeout <= 0 {
		serializeTimeout = DefaultNotifSerializeTimeout
	}
	orderedStdout := newOrderedPipe(process.Stdout(), processedCh, h.lifecycleContext().Done(), serializeTimeout,
		h.loadMirroredSessionID)
	h.acpConn = acpsdk.NewClientSideConnection(client, process.Stdin(), orderedStdout)
}
