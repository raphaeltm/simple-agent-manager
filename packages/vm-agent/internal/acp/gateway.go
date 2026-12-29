package acp

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/gorilla/websocket"
	"log/slog"
	"sync"
	"time"
)

const localShellPath = "/bin/sh"
const geminiInstallPackage = "@google/gemini-cli@0.61.0"
const vibeInstallPackage = "mistral-vibe==2.25.8"
const ampCLIInstallPackage = "@ampcode/cli@0.0.1790261352-g2ab14a"

const claudeACPAdapterName = "@agentclientprotocol/claude-agent-acp"

// Bumping the Claude ACP pin: steering trusts the adapter's version
// (unsupportedReason), so rerun the real-adapter tests against the new build
// before shipping it: SAM_STEER_CLAUDE_ACP=<bin> SAM_STEER_CLAUDE_CODE=claude
// go test ./internal/acp -run 'TestShippedClaude' (they skip without the binaries).
const claudeACPInstallPackage = "@agentclientprotocol/claude-agent-acp@0.119.0"
const claudeCodeMinVersion = "2.1.354"
const claudeCodeInstallPackage = "@anthropic-ai/claude-code@2.1.354"

// claudeCodeExecutableEnv tells claude-agent-acp which Claude Code binary to run.
const claudeCodeExecutableEnv = "CLAUDE_CODE_EXECUTABLE"
const claudeCodeInstallCommand = "npm install -g " + claudeACPInstallPackage + " " + claudeCodeInstallPackage

// Bumping either Codex pin: rerun TestCodexRunsRepositoryHooksWithSAMConfig with the new
// packages. Repository hooks rely on the adapter trusting the session roots as projects and
// on Codex honouring the bypass_hook_trust thread override (session_host_agent_config.go).
const codexACPInstallPackage = "@agentclientprotocol/codex-acp@2.14.0"
const codexCLIInstallPackage = "@openai/codex@0.177.3"
const codexACPInstallCommand = "npm install -g " + codexACPInstallPackage + " " + codexCLIInstallPackage

var (
	claudePackages = []string{claudeACPInstallPackage, claudeCodeInstallPackage}
	codexPackages  = []string{codexACPInstallPackage, codexCLIInstallPackage}
)

// BootLogReporter sends structured log entries to the control plane.
// It must be non-nil and have a valid token for logging to work.
type BootLogReporter interface {
	Log(step, status, message string, detail ...string)
}

// ErrorReporter sends structured error entries to CF Workers observability.
// All methods must be nil-safe.
type ErrorReporter interface {
	ReportError(err error, source, workspaceID string, ctx map[string]interface{})
	ReportInfo(message, source, workspaceID string, ctx map[string]interface{})
	ReportWarn(message, source, workspaceID string, ctx map[string]interface{})
}

// EventAppender appends structured events to the workspace event log.
// This allows the gateway to emit events visible in the UI event log
// without depending on the server package directly.
type EventAppender interface {
	AppendEvent(workspaceID, level, eventType, message string, detail map[string]interface{})
}

// SessionUpdater persists ACP session IDs for reconnection with LoadSession.
type SessionUpdater interface {
	// UpdateAcpSessionID updates the ACP session ID and agent type for a session.
	UpdateAcpSessionID(workspaceID, sessionID, acpSessionID, agentType string) error
}

// TabSessionUpdater persists ACP session IDs to the SQLite persistence store.
type TabSessionUpdater interface {
	// UpdateTabAcpSessionID updates the ACP session ID for a tab.
	UpdateTabAcpSessionID(tabID, acpSessionID string) error
}

// TabLastPromptUpdater persists the last user prompt for session discoverability.
type TabLastPromptUpdater interface {
	// UpdateTabLastPrompt updates the last user message for a tab.
	UpdateTabLastPrompt(tabID, lastPrompt string) error
}

// SessionLastPromptUpdater persists the last user prompt in the in-memory session manager.
type SessionLastPromptUpdater interface {
	// UpdateLastPrompt stores the last user message for a session.
	UpdateLastPrompt(workspaceID, sessionID, lastPrompt string) error
}

// CredentialSyncer syncs updated credentials back to the control plane.
// This is used for agents with file-based credential injection (e.g. codex-acp
// auth.json) where the agent may refresh tokens during a session.
type CredentialSyncer interface {
	// SyncCredential sends updated credential content back to the control plane.
	// agentType identifies the agent (e.g. "openai-codex").
	// credentialKind is "api-key" or "oauth-token".
	// credential is the raw credential content (e.g. auth.json body).
	SyncCredential(ctx context.Context, workspaceID, agentType, credentialKind, credential string) error
}

// MessageReporter enqueues chat messages for batched delivery to the control plane.
// All methods must be nil-safe (a nil reporter is a no-op).
type MessageReporter interface {
	// Enqueue adds a message to the outbox for eventual HTTP delivery.
	Enqueue(msg MessageReportEntry) error
}

// ToolLifecycleObserver observes sanitized ACP tool-call lifecycle edges.
// Implementations must not persist raw prompts, arguments, outputs, commands, paths, or env.
type ToolLifecycleObserver interface {
	RecordACPToolCall(toolCallID string, status string, kind string, toolName string, at time.Time)
	ReconcileACPToolCalls(at time.Time)
}

// MessageReportEntry is the data needed to enqueue a chat message.
// It mirrors messagereport.Message but lives in the acp package to avoid
// circular imports.
type MessageReportEntry struct {
	MessageID    string
	SessionID    string
	Role         string
	Content      string
	ToolMetadata string
	Timestamp    string
	Origin       string
}

// Gateway bridges a browser viewer to its shared SessionHost.
type Gateway struct {
	host     *SessionHost
	viewerID string
	conn     *websocket.Conn
	// viewerDone is closed when the viewer's write pump exits (write failure).
	// The read loop selects on this to exit immediately instead of waiting for
	// the read deadline (40s) to expire.
	viewerDone <-chan struct{}

	mu     sync.Mutex
	closed bool
}

// NewGateway creates a new Gateway that relays WebSocket messages to a SessionHost.
func NewGateway(host *SessionHost, conn *websocket.Conn, viewerID string, viewerDone <-chan struct{}) *Gateway {
	return &Gateway{
		host:       host,
		viewerID:   viewerID,
		conn:       conn,
		viewerDone: viewerDone,
	}
}

// Close terminates the gateway by closing the underlying WebSocket connection.
// This causes Run() to return. The agent process is NOT stopped.
func (g *Gateway) Close() {
	g.mu.Lock()
	g.closed = true
	g.mu.Unlock()

	g.conn.WriteControl(
		websocket.CloseMessage,
		websocket.FormatCloseMessage(websocket.CloseGoingAway, "connection closed"),
		time.Now().Add(5*time.Second),
	)
	g.conn.Close()
}

// DefaultPingInterval is the default interval between WebSocket pings to detect stale connections.
// Override via ACP_PING_INTERVAL env var.
const DefaultPingInterval = 30 * time.Second

// DefaultPongTimeout is the default deadline for receiving a pong after sending a ping.
// Override via ACP_PONG_TIMEOUT env var.
const DefaultPongTimeout = 10 * time.Second

// Run reads WebSocket messages and routes them to the SessionHost.
// It blocks until the WebSocket closes or the context is cancelled.
// When it returns, the caller should call SessionHost.DetachViewer().
func (g *Gateway) Run(ctx context.Context) error {
	// Resolve ping/pong intervals from host config, falling back to defaults.
	pi := g.host.config.PingInterval
	if pi <= 0 {
		pi = DefaultPingInterval
	}
	pt := g.host.config.PongTimeout
	if pt <= 0 {
		pt = DefaultPongTimeout
	}

	// Configure pong handler to extend the read deadline when pong is received.
	g.conn.SetReadDeadline(time.Now().Add(pi + pt))
	g.conn.SetPongHandler(func(string) error {
		g.conn.SetReadDeadline(time.Now().Add(pi + pt))
		return nil
	})

	// Start ping ticker to detect stale connections
	pingTicker := time.NewTicker(pi)
	defer pingTicker.Stop()

	// Run ping sender in background
	go func() {
		for range pingTicker.C {
			g.mu.Lock()
			closed := g.closed
			g.mu.Unlock()
			if closed {
				return
			}
			// Write ping directly on the connection — viewer write pump handles
			// data messages, but control frames are safe to write concurrently.
			err := g.conn.WriteControl(
				websocket.PingMessage,
				nil,
				time.Now().Add(5*time.Second),
			)
			if err != nil {
				return
			}
		}
	}()

	// Read WebSocket messages and route to SessionHost.
	// We use a goroutine for reading because ReadMessage() is blocking and
	// we need to also select on viewerDone (write pump failure) and ctx.Done().
	type readResult struct {
		msgType int
		data    []byte
		err     error
	}
	readCh := make(chan readResult, 1)

	go func() {
		for {
			msgType, data, err := g.conn.ReadMessage()
			readCh <- readResult{msgType, data, err}
			if err != nil {
				return
			}
		}
	}()

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-g.viewerDone:
			// Write pump died — connection is broken, exit immediately
			return fmt.Errorf("viewer write pump closed")
		case msg := <-readCh:
			if msg.err != nil {
				g.mu.Lock()
				wasClosed := g.closed
				g.mu.Unlock()
				if wasClosed || websocket.IsCloseError(msg.err, websocket.CloseNormalClosure, websocket.CloseGoingAway) {
					return nil
				}
				return fmt.Errorf("WebSocket read error: %w", msg.err)
			}

			// Reset read deadline on any message
			g.conn.SetReadDeadline(time.Now().Add(pi + pt))

			if msg.msgType != websocket.TextMessage {
				continue
			}

			g.handleMessage(ctx, msg.data)
		}
	}
}

// handleMessage parses a WebSocket message and routes it to the SessionHost.
func (g *Gateway) handleMessage(ctx context.Context, data []byte) {
	// Check for control messages (select_agent, ping)
	var control struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(data, &control); err == nil {
		switch ControlMessageType(control.Type) {
		case MsgSelectAgent:
			var selectMsg SelectAgentMessage
			if err := json.Unmarshal(data, &selectMsg); err == nil {
				go g.host.SelectAgent(ctx, selectMsg.AgentType)
			}
			return
		case MsgPing:
			// Application-level keepalive: respond with pong via the viewer's
			// send channel so the message flows through the same write path as
			// all other data. This works through any proxy (Cloudflare, etc.)
			// because it is a regular data frame, not a WebSocket control frame.
			g.host.SendPongToViewer(g.viewerID)
			return
		}
	}

	// Parse as JSON-RPC
	var rpcMsg struct {
		JSONRPC string          `json:"jsonrpc"`
		Method  string          `json:"method"`
		ID      json.RawMessage `json:"id,omitempty"`
		Params  json.RawMessage `json:"params,omitempty"`
	}
	if err := json.Unmarshal(data, &rpcMsg); err != nil {
		slog.Warn("Failed to parse WebSocket message", "error", err)
		return
	}

	switch rpcMsg.Method {
	case "session/prompt":
		go g.host.HandlePrompt(ctx, rpcMsg.ID, rpcMsg.Params, g.viewerID, false)
	case "session/cancel":
		// Cancel the in-flight prompt context. Also forward to agent stdin
		// so the agent process itself can react to the cancellation signal.
		if g.host.AgentType() == "opencode" {
			g.host.cancelPrompt(false)
			g.host.StopProcessForPromptCancel()
		} else {
			g.host.CancelPrompt()
			// Construct a well-formed cancel message with sessionId rather than
			// forwarding raw browser data which may omit required params.
			cancelMessage, err := g.host.cancelNotification()
			if err != nil {
				slog.Warn("Gateway: could not build session/cancel notification", "error", err)
				return
			}
			g.host.ForwardToAgent(cancelMessage)
		}
	default:
		g.host.ForwardToAgent(data)
	}
}
