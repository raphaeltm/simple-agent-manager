package server

import (
	"context"
	"net/http"
	"regexp"
	"sync"
	"sync/atomic"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/cache"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/container"
	"github.com/workspace/vm-agent/internal/deploy"
	"github.com/workspace/vm-agent/internal/errorreport"
	"github.com/workspace/vm-agent/internal/eventstore"
	"github.com/workspace/vm-agent/internal/logreader"
	"github.com/workspace/vm-agent/internal/messagereport"
	"github.com/workspace/vm-agent/internal/persistence"
	"github.com/workspace/vm-agent/internal/ports"
	"github.com/workspace/vm-agent/internal/publish"
	"github.com/workspace/vm-agent/internal/resourcehistory"
	"github.com/workspace/vm-agent/internal/resourcemon"
	"github.com/workspace/vm-agent/internal/sysinfo"
)

// profileOverrides holds model/permissionMode/effort/opencode provider overrides from agent profiles.
// Passed from the control plane in the start-agent-session request.
type profileOverrides struct {
	StartFingerprint string // immutable request identity for an eviction-owned start replay
	SettingsResolved bool
	Model            string
	PermissionMode   string
	Effort           string
	OpencodeProvider string
	OpencodeBaseURL  string
}

// taskCallbackContext binds a prompt-completion callback to the task/workspace
// that owns a specific agent session. It must be session-scoped: nodes can host
// multiple workspaces over their lifetime.
type taskCallbackContext struct {
	ProjectID   string
	TaskID      string
	WorkspaceID string
	TaskMode    string
	// FreshWorkspace only names a failed start (agent_start_failed). It stays set for a repeated start
	// of the same session, so on its own it never authorizes discarding workspace data.
	FreshWorkspace bool
}

const fatalErrorStopReason = acp.FatalErrorStopReason

// Protocol code consumed by the API's startup-failure handling. It is not deletion authority on its own:
// on a person's own machine the API also needs priorPromptAccepted to be exactly false, and its own checks.
const agentStartupFailedStopReason = "agent_start_failed"

var safePromptTimeoutMessage = regexp.MustCompile(`^Prompt timed out after [0-9hms.µ]+$`)

// Server is the HTTP server for the VM Agent.
type Server struct {
	startupPreservation             startupPreservationState
	startupPreservationProcessCheck func(context.Context) error

	systemProvisioning     *systemProvisioningBarrier
	dockerModeReporter     atomic.Pointer[dockerModeReporterBox]
	workspaceNetwork       atomic.Pointer[workspaceNetworkBox]
	config                 *config.Config
	httpServer             *http.Server
	tunnelServer           *http.Server // loopback Cloudflare Tunnel ingress; nil unless enabled
	jwtValidator           *auth.JWTValidator
	sessionManager         *auth.SessionManager
	sysInfoCollector       *sysinfo.Collector
	workspaceMu            sync.RWMutex
	workspaces             map[string]*WorkspaceRuntime
	buildQueue             chan struct{}
	readyRetryMu           sync.Mutex // guards retryPendingReadyCallbacks — only one run at a time
	evictionDeliveryMu     sync.Mutex // One bounded eviction callback delivery at a time.
	evictionFinalizing     sync.Map   // Workspaces between the eviction stop intent and the recorded eviction.
	eventMu                sync.RWMutex
	nodeEvents             []EventRecord
	workspaceEvents        map[string][]EventRecord
	eventStore             *eventstore.Store
	resourceMonitor        *resourcemon.Monitor
	resourceGuard          *resourcemon.ResourceGuard
	resourceEviction       *resourcemon.EvictionController
	resourceHistoryMu      sync.Mutex
	resourceHistories      map[string]*resourcehistory.Collector
	resourceHistoryStarted atomic.Bool
	resourceHistoryStops   map[string]chan struct{}
	historyShutdown        bool
	agentSessions          *agentsessions.Manager
	acpConfig              acp.GatewayConfig
	sessionHostMu          sync.Mutex
	sessionHosts           map[string]*acp.SessionHost
	stoppingSessionHosts   map[*acp.SessionHost]string       // taken from sessionHosts, still stopping; see takeSessionHostsLocked
	sessionRestores        map[string]*sessionRestoreAttempt // guarded by sessionHostMu
	sessionCreations       map[string]chan struct{}          // guarded by sessionHostMu
	rememberedSessionsMu   sync.Mutex                        // the files of session_restart_memory.go, and agentsEnding
	agentsEnding           atomic.Bool                       // this agent is shutting down; set while holding rememberedSessionsMu
	unsavedSessions        map[string]rememberedSession      // records that could not be written, by chat; rememberedSessionsMu
	queuedStartsMu         sync.Mutex
	queuedStarts           map[string]struct{}             // queued starts under way, by workspace:session:delivery (beginQueuedStart)
	resumingSessions       map[string]bool                 // chats session_restart_resume.go is bringing back; sessionHostMu
	restartBegan           atomic.Int64                    // Unix ms when this agent began to bring back the chats of the previous one
	resumes                sync.WaitGroup                  // every return of a chat, until SAM is told how it went
	sessionMcpServers      map[string][]acp.McpServerEntry // hostKey → MCP servers for ACP injection
	sessionProfileOvr      map[string]profileOverrides     // hostKey → model/permissionMode/effort overrides from agent profiles
	sessionTaskCtx         map[string]taskCallbackContext  // hostKey → task callback ownership context
	store                  *persistence.Store
	executionRuntimeID     string
	errorReporter          *errorreport.Reporter
	messageReportersMu     sync.RWMutex
	messageReporters       map[string]*messagereport.Reporter // keyed by workspaceID
	worktreeCacheMu        sync.RWMutex
	worktreeCache          map[string]cachedWorktreeList
	logReader              *logreader.Reader
	bootLogBroadcasters    *BootLogBroadcasterManager
	containerDiscovery     *container.Discovery
	gitHubCLIMu            sync.Mutex
	gitHubCLIInstalls      map[string]*gitHubCLIInstall // background GitHub CLI installs by workspace (github_cli_install.go)
	portScannerMu          sync.RWMutex
	portScanners           map[string]*ports.Scanner
	portDiscoveries        map[string]*container.Discovery // per-workspace container discovery
	bootstrapComplete      atomic.Bool
	selfRestartRequested   atomic.Bool // set once an Operations-approved restart is pending
	callbackTokenMu        sync.RWMutex
	callbackToken          string
	devcontainerCache      *cache.Store          // Stored devcontainer images; nil when the cache is off.
	tokenRenewal           workspaceTokenRenewal // workspace callback token renewal (workspace_callback_token_renewal.go)
	machineToken           machineTokenHandOver  // workspace credentials handed to a machine service (workspace_token_machine_handover.go)
	mcpTokenRenewal        samMcpTokenRenewal    // SAM MCP token renewal (workspace_mcp_token_renewal.go)
	callbacksTerminal      atomic.Bool
	nodeCallbackMu         sync.Mutex // serializes identity transitions, never held over HTTP
	callbackResumeC        chan struct{}
	nodeRepairLastAt       time.Time
	nodeRepairNow          func() time.Time
	// turnRecordingHook runs when a prompt reaches the step that puts its turn on record, before
	// that step takes the records' lock. Tests only: it marks the prompt as waiting on that lock.
	turnRecordingHook func()
	// restartCheckedHook runs after a restart passed its unlocked credential check and before the
	// claim re-reads under nodeCallbackMu. Tests only: it lets a write land in that gap.
	restartCheckedHook     func()
	callbackRevision       uint64       // protected by nodeCallbackMu, also fences identical token redelivery
	httpClient             *http.Client // shared HTTP client with timeout for control-plane callbacks
	done                   chan struct{}
	stopOnce               sync.Once
	stopErrMu              sync.Mutex
	stopErr                error
	approvedCommandsMu     sync.Mutex
	approvedStopping       bool
	approvedRecoveryCancel context.CancelFunc
	approvedRecoveryDone   chan struct{}
	approvedCommands       map[string]*approvedCommandState
	secretExecMu           sync.Mutex
	secretExecJobs         map[string]*secretExecState
	// Optional external runtime observation hook for integration tests.
	secretExecContextResolver func(context.Context, string, string) (string, string, string, error)
	// Explicit base environment for local execution tests; nil uses the runtime environment.
	secretExecBaseEnv     []string
	publishJobsMu         sync.Mutex
	publishJobs           map[string]publishJobState
	buildPublishRunner    func(context.Context, *preparedBuildPublish, publish.EventSink) (*publish.ReleaseResult, error)
	applyWatchdogMu       sync.Mutex
	applyWatchdogs        map[string]chan struct{}
	sessionSnapshotMu     sync.Mutex
	sessionSnapshotLocks  map[string]sessionSnapshotLock
	sessionSnapshotRunner func(context.Context, *sessionSnapshotHandlerInput) (map[string]interface{}, error)

	workspaceDeletionCancel context.CancelFunc
	workspaceDeletionDone   chan struct{}
	workspaceDeletionWake   chan struct{}
	workspaceLifecycleMu    sync.Mutex
	workspaceLifecycleLocks map[string]*workspaceLifecycleEntry

	// inFlightJobs dedupes detached deployment work by job id. The heartbeat
	// re-advertises a pending release on every tick until observed.AppliedSeq
	// catches up, and that only happens after a full successful apply — so
	// without this, any release slower than one heartbeat interval spawns another
	// concurrent apply per tick, each re-running the whole control-plane fetch.
	inFlightJobsMu sync.Mutex
	inFlightJobs   map[string]struct{}

	// Deployment mode — one Engine per placed deployment environment.
	deployMu      sync.Mutex
	deployEngines map[string]*deploy.Engine
	// deployCaddyfilePath overrides the node Caddy's root Caddyfile (tests); empty means
	// deploy.DefaultCaddyfilePath, the path every engine writes.
	deployCaddyfilePath string
	deployRetiring      map[string]bool
	deployVerifier      *deploy.Verifier

	// Trusted interaction config from an authenticated manual session create.
	sessionManualInteractionConfig map[string]acp.AcpInteractionRuntimeConfig
}

type cachedWorktreeList struct {
	worktrees []WorktreeInfo
	expiresAt time.Time
}

func configuredWorkspaceBuildQueueDepth(cfg *config.Config) int {
	if cfg == nil ||
		cfg.WorkspaceBuildQueueDepth < 1 ||
		cfg.WorkspaceBuildQueueDepth > config.MaxWorkspaceBuildQueueDepth {
		return config.DefaultWorkspaceBuildQueueDepth
	}
	return cfg.WorkspaceBuildQueueDepth
}

func (s *Server) controlPlaneHTTPClient(timeout time.Duration) *http.Client {
	if timeout <= 0 && s.config != nil {
		timeout = s.config.HTTPCallbackTimeout
	}

	if s.httpClient != nil {
		if timeout <= 0 || s.httpClient.Timeout == timeout {
			return s.httpClient
		}
	}

	return config.NewControlPlaneClient(timeout)
}

type WorkspaceRuntime struct {
	ID                     string
	Repository             string
	Branch                 string
	BaseBranch             string
	DefaultBranch          string // project's actual default branch (e.g. "main"); used by the push guard
	RepoProvider           string
	CloneURL               string
	RepositoryHost         string
	InternalGitURL         string
	RepositoryPath         string
	Status                 string
	CreatedAt              time.Time
	UpdatedAt              time.Time
	WorkspaceDir           string
	ContainerLabelValue    string
	ContainerWorkDir       string
	ContainerUser          string
	CallbackToken          string
	ProjectID              string
	ChatSessionID          string
	EvictionGeneration     string // Durable fence for callbacks from a previous workspace run.
	MetadataUnavailable    bool   // Refuse recovery when the durable eviction state could not be read.
	PreviousAgents         bool   // An earlier run of this agent may have left coding agents in the container. workspaceMu; cleared only under the lifecycle lock.
	TaskID                 string
	GitUserName            string
	GitUserEmail           string
	GitHubID               string
	Lightweight            bool   // Skip devcontainer build, use fallback image for faster startup
	DevcontainerConfigName string // Named devcontainer config (subdirectory under .devcontainer/)
	ProvisioningActive     bool

	// ReadyCallbackPending is true when the workspace provisioned successfully but
	// the workspace-ready callback to the control plane failed (e.g., transient
	// network issue). The heartbeat loop retries the callback when connectivity
	// is restored.
	ReadyCallbackPending bool
	// ReadyCallbackStatus is the status to report when retrying the callback
	// ("running" or "recovery").
	ReadyCallbackStatus string
}

type EventRecord struct {
	ID          string                 `json:"id"`
	NodeID      string                 `json:"nodeId,omitempty"`
	WorkspaceID string                 `json:"workspaceId,omitempty"`
	Level       string                 `json:"level"`
	Type        string                 `json:"type"`
	Message     string                 `json:"message"`
	Detail      map[string]interface{} `json:"detail,omitempty"`
	CreatedAt   string                 `json:"createdAt"`
}

func defaultWorkspaceScope(workspaceID, nodeID string) string {
	if workspaceID != "" {
		return workspaceID
	}
	return nodeID
}

func bootMessageReporterWorkspaceID(cfg *config.Config) (string, bool) {
	if cfg == nil || cfg.ProjectID == "" || cfg.ChatSessionID == "" || cfg.WorkspaceID == "" {
		return "", false
	}
	return cfg.WorkspaceID, true
}

// markReadyCallbackPending flags a workspace's ready callback as undelivered so
// the heartbeat loop can retry it when connectivity is restored.
func (s *Server) markReadyCallbackPending(workspaceID, readyStatus string) {
	s.workspaceMu.Lock()
	defer s.workspaceMu.Unlock()
	if runtime, ok := s.workspaces[workspaceID]; ok {
		runtime.ReadyCallbackPending = true
		runtime.ReadyCallbackStatus = readyStatus
	}
}

// pendingCallbackEntry holds the data needed to retry a single workspace-ready callback.
type pendingCallbackEntry struct {
	WorkspaceID   string
	CallbackToken string
	Status        string
}

// pendingReadyCallbacks returns workspace IDs and their ready statuses for all
// workspaces whose ready callback has not been delivered.
func (s *Server) pendingReadyCallbacks() []pendingCallbackEntry {
	// Read the node-level fallback token before entering workspaceMu
	// to avoid a data race: callbackToken is protected by callbackTokenMu,
	// not by workspaceMu.
	nodeLevelToken := s.getCallbackToken()

	s.workspaceMu.RLock()
	defer s.workspaceMu.RUnlock()
	var pending []pendingCallbackEntry
	for _, runtime := range s.workspaces {
		if runtime.ReadyCallbackPending {
			token := runtime.CallbackToken
			if token == "" {
				token = nodeLevelToken
			}
			pending = append(pending, pendingCallbackEntry{
				WorkspaceID:   runtime.ID,
				CallbackToken: token,
				Status:        runtime.ReadyCallbackStatus,
			})
		}
	}
	return pending
}

// clearReadyCallbackPending clears the pending callback flag for a workspace.
func (s *Server) clearReadyCallbackPending(workspaceID string) {
	s.workspaceMu.Lock()
	defer s.workspaceMu.Unlock()
	if runtime, ok := s.workspaces[workspaceID]; ok {
		runtime.ReadyCallbackPending = false
		runtime.ReadyCallbackStatus = ""
	}
}
