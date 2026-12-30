package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync/atomic"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

// HandlePrompt routes a session/prompt request through the ACP SDK.
// Only one prompt runs at a time — concurrent requests are serialized.
//
// trustedSource distinguishes a SAM control-plane prompt (the initial task
// prompt / injected instructions built server-side) from a browser viewer
// prompt relayed over the WebSocket gateway. The SAM system-origin marker
// (_meta["sam.origin"]="system") is only honored from a trusted source; an
// untrusted browser prompt must not be able to mark its own content as
// origin=system (which would hide it from search, dedup, topic, and attention).
func (h *SessionHost) HandlePrompt(ctx context.Context, reqID json.RawMessage, params json.RawMessage, viewerID string, trustedSource bool) {
	accepted, ok := h.AcceptPrompt(ctx, reqID, params, viewerID, trustedSource, "", nil)
	if !ok {
		return
	}
	accepted.Run()
}

// AcceptedPrompt is a synchronously reserved prompt that has not yet invoked
// the ACP agent. The HTTP delivery path uses this boundary to durably claim a
// receipt after admission but immediately before Run performs the invocation.
type AcceptedPrompt struct {
	host          *SessionHost
	ctx           context.Context
	cancel        context.CancelFunc
	reqID         json.RawMessage
	request       preparedPromptRequest
	viewerID      string
	timeout       time.Duration
	attempt       *promptAttempt
	trustedSource bool
}

// AcceptPrompt validates and reserves one prompt without invoking the agent.
// It returns false after emitting the legacy JSON-RPC error when admission
// fails. Only an accepted prompt creates a new prompt epoch.
func (h *SessionHost) AcceptPrompt(
	ctx context.Context,
	reqID json.RawMessage,
	params json.RawMessage,
	viewerID string,
	trustedSource bool,
	deliveryID string,
	observer PromptTerminalObserver,
) (*AcceptedPrompt, bool) {
	accepted, ok, _ := h.AcceptPromptRecorded(ctx, reqID, params, viewerID, trustedSource, deliveryID, observer, nil)
	return accepted, ok
}

// AcceptPromptRecorded is AcceptPrompt with a step, record, that runs once the host is reserved and
// before anything of the prompt is mirrored, kept or reported. The server saves the chat's turn there:
// SAM counts an accepted delivery as delivered, so a restart after the answer must find the turn. If
// record fails the host is released as if the prompt never came, and its error is returned so the
// caller can refuse the delivery. A nil record is AcceptPrompt.
func (h *SessionHost) AcceptPromptRecorded(
	ctx context.Context,
	reqID json.RawMessage,
	params json.RawMessage,
	viewerID string,
	trustedSource bool,
	deliveryID string,
	observer PromptTerminalObserver,
	record func() error,
) (*AcceptedPrompt, bool, error) {
	if h.Status() != HostReady {
		h.sendJSONRPCErrorToViewer(viewerID, reqID, -32603, "Agent is not ready for prompts")
		return nil, false, nil
	}
	promptReq, ok := h.preparePromptRequest(params, viewerID, reqID, trustedSource)
	if !ok {
		return nil, false, nil
	}

	promptCtx, promptCancel, promptTimeout := h.newPromptContext(ctx)
	messageID := ""
	if viewerID == "control-plane" || viewerID == "server" {
		messageID = promptReq.messageID
	}
	// Readiness and this prepared connection must still hold when the slot is
	// reserved. A competing runtime transition can invalidate the earlier read.
	h.mu.RLock()
	current := h.status == HostReady && h.acpConn == promptReq.acpConn && h.sessionID == promptReq.sessionID
	var attempt *promptAttempt
	if current {
		attempt, ok = h.beginPromptForDeliveryWithMessageID(promptCtx, promptCancel, deliveryID, messageID, observer)
	}
	h.mu.RUnlock()
	if !current {
		promptCancel()
		h.sendJSONRPCErrorToViewer(viewerID, reqID, -32603, "Agent is not ready for prompts")
		return nil, false, nil
	}
	if !ok {
		promptCancel()
		h.sendJSONRPCErrorToViewer(viewerID, reqID, -32603, "Prompt already in progress")
		return nil, false, nil
	}
	if record != nil {
		if err := attempt.admitOnRecord(h, record); err != nil {
			promptCancel()
			return nil, false, err
		}
	}

	// These side effects occur only after the serialization gate accepts the
	// prompt. A rejected concurrent delivery therefore cannot be persisted or
	// mirrored as if the agent had consumed it.
	h.persistLastPrompt(promptReq.firstTextContent)
	h.injectUserMessageNotifications(promptReq.sessionID, promptReq.blocks, promptReq.messageID)
	h.cancelAutoSuspendTimer()

	return &AcceptedPrompt{
		host:          h,
		ctx:           promptCtx,
		cancel:        promptCancel,
		reqID:         append(json.RawMessage(nil), reqID...),
		request:       promptReq,
		viewerID:      viewerID,
		timeout:       promptTimeout,
		attempt:       attempt,
		trustedSource: trustedSource,
	}, true, nil
}

// MarkHousekeeping says that the prompt is SAM's own question about the session, not work on the
// task. Call it before Run.
func (p *AcceptedPrompt) MarkHousekeeping() { p.attempt.housekeeping.Store(true) }

// Abort releases an accepted prompt before ACP invocation. It is used only
// when the durable receipt claim fails closed.
func (p *AcceptedPrompt) Abort(err error) {
	if err == nil {
		err = errors.New("prompt admission aborted")
	}
	p.attempt.completeWith(p.host, "error", err, p.host.stopPromptActivityRereport)
	p.cancel()
}

// Run invokes an already accepted prompt and blocks until ACP returns or crash
// recovery takes ownership of the terminal outcome.
func (p *AcceptedPrompt) Run() {
	h := p.host
	defer p.cancel()
	defer close(p.attempt.rpcDone)
	// Capture recovery prerequisites before dispatch: monitorProcessExit can
	// clear live fields before Prompt returns "peer disconnected". This snapshot
	// lets finishPromptWithError still begin LoadSession recovery.
	recovery := h.captureCrashRecoveryPrerequisites()
	info := promptStartInfo{startedAt: p.attempt.startedAt, timeout: p.timeout, viewerID: p.viewerID, recovery: recovery}
	if !h.isPromptActive(p.attempt.id) {
		return
	}
	// Persist before status notifications: lifecycle reporting can synchronously
	// write SQLite. A restart during that I/O must already know about this turn.
	p.attempt.noteTurnStarted(h)
	if !h.isPromptActive(p.attempt.id) {
		return
	}
	// The terminal arbiter also guards the status write, so completion between
	// this active check and publication cannot resurrect prompting.
	if !h.markPromptStarted(p.attempt, p.request.acpConn, p.request.sessionID, len(p.request.blocks), p.viewerID) {
		h.finishPromptForRetiredRuntime(p.attempt, p.reqID, info, nil)
		return
	}
	// Publish prompting before arming its watchdog or doing the filesystem probe. A
	// timeout during the probe must never be overwritten by a later status write.
	promptDone := h.startPromptWatchdog(p.attempt, p.ctx, p.viewerID, p.reqID, p.timeout)
	defer close(promptDone)
	var resp acpsdk.PromptResponse
	var err error
	err = h.checkPromptAgentState(p.ctx, p.request, p.attempt, p.reqID, info)
	if !h.isPromptActive(p.attempt.id) {
		return
	}
	if errors.Is(err, errPromptRuntimeRetired) {
		h.finishPromptForRetiredRuntime(p.attempt, p.reqID, info, nil)
		return
	}
	if p.ctx.Err() != nil {
		p.finishCancelledBeforeInvocation()
		return
	}
	if err == nil {
		// A filesystem refusal never invokes ACP, so keep its restore warning pending.
		p.attachPendingPromptNote()
		resp, err = h.promptWithTransientRetry(p.ctx, p.request, p.attempt, p.reqID, info, credentialAttribution{CredentialReference: p.attempt.credentialReference, CredentialGeneration: p.attempt.credentialGeneration})
	}
	if errors.Is(err, errPromptRuntimeRetired) {
		h.finishPromptForRetiredRuntime(p.attempt, p.reqID, info, nil)
		return
	}

	if !h.isPromptActive(p.attempt.id) {
		return
	}
	cancelRequested := h.isPromptCancelRequested(p.attempt.id)
	if p.attempt.checkpointRequested.Load() && !cancelRequested && err != nil {
		// Checkpoint rollover owns this cancellation. The terminal arbiter is
		// completed only after strict same-session LoadSession succeeds or fails.
		return
	}
	h.finishPrompt(p.attempt, p.ctx, p.reqID, info, resp, err, cancelRequested)
}

func (h *SessionHost) promptWithTransientRetry(
	promptCtx context.Context,
	promptReq preparedPromptRequest,
	owner *promptAttempt,
	reqID json.RawMessage,
	info promptStartInfo,
	accepted ...credentialAttribution,
) (acpsdk.PromptResponse, error) {
	// Retrying is limited to hard Prompt() errors before an ACP response is
	// accepted. User-message persistence and synthetic broadcasts happen once
	// before this loop, so retries do not duplicate the user's prompt locally.
	maxRetries := h.config.PromptRetryMaxRetries
	if maxRetries < 0 {
		maxRetries = 0
	}
	totalAttempts := maxRetries + 1
	delay := h.config.PromptRetryInitialDelay
	if delay <= 0 {
		delay = DefaultPromptRetryInitialDelay
	}
	maxDelay := h.config.PromptRetryMaxDelay
	if maxDelay <= 0 {
		maxDelay = DefaultPromptRetryMaxDelay
	}
	if maxDelay < delay {
		maxDelay = delay
	}

	var resp acpsdk.PromptResponse
	var err error
	for attempt := 1; attempt <= totalAttempts; attempt++ {
		if attempt > 1 {
			if stateErr := h.checkPromptAgentState(promptCtx, promptReq, owner, reqID, info, err); stateErr != nil {
				h.finishRetiredProbe(stateErr, err, owner, reqID, info)
				return resp, stateErr
			}
		}
		resp, err = promptReq.acpConn.Prompt(promptCtx, acpsdk.PromptRequest{
			SessionId: promptReq.sessionID,
			Prompt:    promptReq.blocks,
		})
		if err == nil {
			return resp, nil
		}
		// Register disconnect recovery immediately. A filesystem probe here can
		// outlast the process monitor's exit grace and turn a recoverable crash
		// into a terminal active-prompt failure. Recovery checks state at startup.
		if isCrashPromptError(err) {
			return resp, err
		}
		if stateErr := h.checkPromptAgentState(promptCtx, promptReq, owner, reqID, info, err); stateErr != nil {
			h.finishRetiredProbe(stateErr, err, owner, reqID, info)
			return resp, stateErr
		}
		if !h.shouldRetryPromptError(promptCtx, err, attempt, totalAttempts, accepted...) {
			return resp, err
		}

		h.reportPromptRetry(promptReq.sessionID, attempt, totalAttempts, delay, info.startedAt, err)
		if sleepErr := h.sleepBeforePromptRetry(promptCtx, delay); sleepErr != nil {
			return resp, sleepErr
		}
		delay = nextPromptRetryDelay(delay, maxDelay)
	}
	return resp, err
}

func isTransientProviderPromptError(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	msg := strings.ToLower(err.Error())
	signals := []string{
		"api error: 529",
		"http 529",
		"status 529",
		"status_code\":529",
		"statuscode\":529",
		"overloaded_error",
		"overloaded",
		"api error: 500",
		"http 500",
		"status 500",
		"status_code\":500",
		"statuscode\":500",
		"api error: 502",
		"http 502",
		"status 502",
		"status_code\":502",
		"statuscode\":502",
		"rate_limit_error",
		"rate limit",
		"rate-limit",
		"too many requests",
		"api error: 429",
		"http 429",
		"status 429",
		"status_code\":429",
		"statuscode\":429",
		"api error: 503",
		"http 503",
		"status 503",
		"status_code\":503",
		"statuscode\":503",
		"api error: 504",
		"http 504",
		"status 504",
		"status_code\":504",
		"statuscode\":504",
		"service unavailable",
		"bad gateway",
		"gateway timeout",
		"temporarily unavailable",
		"temporarily_unavailable",
		"temporary unavailable",
		"temporary_unavailable",
	}
	for _, signal := range signals {
		if strings.Contains(msg, signal) {
			return true
		}
	}
	return false
}

type preparedPromptRequest struct {
	stateCheck       *agentStateCheck
	acpConn          *acpsdk.ClientSideConnection
	sessionID        acpsdk.SessionId
	blocks           []acpsdk.ContentBlock
	firstTextContent string
	messageID        string
}

type promptStartInfo struct {
	startedAt time.Time
	timeout   time.Duration
	viewerID  string
	recovery  crashRecoveryPrerequisites
}

func (h *SessionHost) preparePromptRequest(params json.RawMessage, viewerID string, reqID json.RawMessage, trustedSource bool) (preparedPromptRequest, bool) {
	acpConn, sessionID, stateCheck := h.currentACPSession()
	if acpConn == nil || sessionID == acpsdk.SessionId("") {
		slog.Warn("Prompt request received but no ACP session active")
		h.reportLifecycle("warn", "Prompt received but no ACP session active", nil)
		h.sendJSONRPCErrorToViewer(viewerID, reqID, -32603, "No ACP session active")
		return preparedPromptRequest{}, false
	}

	blocks, firstTextContent, messageID, err := parsePromptBlocks(params)
	if err != nil {
		slog.Error("Failed to parse prompt params", "error", err)
		h.sendJSONRPCErrorToViewer(viewerID, reqID, -32602, "Invalid prompt params")
		return preparedPromptRequest{}, false
	}
	if len(blocks) == 0 {
		h.sendJSONRPCErrorToViewer(viewerID, reqID, -32602, "Empty prompt")
		return preparedPromptRequest{}, false
	}
	// Defense-in-depth: only a trusted control-plane prompt may carry the SAM
	// system-origin marker. Strip it from any untrusted (browser viewer) prompt
	// so a viewer cannot mark their own content as origin=system to evade
	// search/dedup/topic/attention.
	if !trustedSource {
		stripInjectedOriginMarker(blocks)
	}
	return preparedPromptRequest{
		stateCheck:       stateCheck,
		acpConn:          acpConn,
		sessionID:        sessionID,
		blocks:           blocks,
		firstTextContent: firstTextContent,
		messageID:        messageID,
	}, true
}

func (h *SessionHost) currentACPSession() (*acpsdk.ClientSideConnection, acpsdk.SessionId, *agentStateCheck) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.acpConn, h.sessionID, h.stateCheck
}

func parsePromptBlocks(params json.RawMessage) ([]acpsdk.ContentBlock, string, string, error) {
	// `_meta` and `annotations` are ACP-standard, optional fields on a text content
	// block (see agentclientprotocol.com/protocol/extensibility). They can carry
	// implementation-specific metadata (e.g. a SAM "this block is system-injected"
	// marker, or `annotations.audience: ["assistant"]`). We preserve them here so the
	// marker is available IN-PROCESS on the returned blocks slice for a future consumer
	// (mirror/persistence origin-tagging); `acpsdk.TextBlock(text)` would drop them (it
	// only sets Text+Type).
	//
	// IMPORTANT: these fields do NOT survive OUTWARD over either ACP transport. Both
	// `acpConn.Prompt` (to the agent CLI) and the mirror broadcast serialize each block
	// via `acpsdk.ContentBlock.MarshalJSON`, whose text variant re-emits only {type,text}
	// — stripping `_meta`/`annotations`. So the marker cannot ride the ACP block to the
	// agent or to viewers; a consumer must propagate origin via the vm-agent's own
	// fields. See TestContentBlockMarshal_DropsMetaAndAnnotations and
	// TestInjectUserMessageNotifications_SDKMarshalStripsMarker.
	var promptParams struct {
		MessageID string `json:"messageId"`
		Prompt    []struct {
			Type        string              `json:"type"`
			Text        string              `json:"text"`
			Meta        acpsdk.Meta         `json:"_meta,omitempty"`
			Annotations *acpsdk.Annotations `json:"annotations,omitempty"`
		} `json:"prompt"`
	}
	if err := json.Unmarshal(params, &promptParams); err != nil {
		return nil, "", "", err
	}

	var blocks []acpsdk.ContentBlock
	var firstTextContent string
	for _, p := range promptParams.Prompt {
		if p.Type != "text" || p.Text == "" {
			continue
		}
		blocks = append(blocks, acpsdk.ContentBlock{Text: &acpsdk.ContentBlockText{
			Type:        "text",
			Text:        p.Text,
			Meta:        p.Meta,
			Annotations: p.Annotations,
		}})
		if firstTextContent == "" {
			firstTextContent = p.Text
		}
	}
	return blocks, firstTextContent, promptParams.MessageID, nil
}

func (h *SessionHost) injectUserMessageNotifications(sessionID acpsdk.SessionId, blocks []acpsdk.ContentBlock, messageID string) {
	userMessageID := messageID
	for _, block := range blocks {
		notif := acpsdk.SessionNotification{
			SessionId: sessionID,
			Update:    acpsdk.UpdateUserMessage(block),
		}
		params := map[string]any{
			"sessionId": sessionID,
			"update":    notif.Update,
		}
		if origin := contentBlockOrigin(block); origin != "" {
			params["origin"] = origin
		}
		data, marshalErr := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"method":  "session/update",
			"params":  params,
		})
		if marshalErr != nil {
			slog.Error("Failed to marshal synthetic user_message_chunk", "error", marshalErr)
			continue
		}
		h.broadcastMessage(data)

		h.enqueueSyntheticUserMessages(notif, &userMessageID)
	}
}

// Keep the first user message's caller-issued identity when persisting chunks.
func (h *SessionHost) enqueueSyntheticUserMessages(notif acpsdk.SessionNotification, userMessageID *string) {
	if h.config.MessageReporter == nil {
		return
	}
	for _, m := range ExtractMessages(notif) {
		if *userMessageID != "" && m.Role == "user" {
			m.MessageID = *userMessageID
			*userMessageID = ""
		}
		if err := h.config.MessageReporter.Enqueue(MessageReportEntry{
			MessageID:    m.MessageID,
			Role:         m.Role,
			Content:      m.Content,
			ToolMetadata: m.ToolMetadata,
			Origin:       m.Origin,
		}); err != nil {
			slog.Warn("messagereport: enqueue synthetic user message failed (non-blocking)",
				"messageId", m.MessageID, "error", err)
		}
	}
}

func (h *SessionHost) cancelAutoSuspendTimer() {
	h.viewerMu.Lock()
	if h.suspendTimer != nil {
		h.suspendTimer.Stop()
		h.suspendTimer = nil
		slog.Info("SessionHost: auto-suspend timer cancelled (prompt started)", "sessionID", h.config.SessionID)
	}
	h.viewerMu.Unlock()
}

func (h *SessionHost) newPromptContext(ctx context.Context) (context.Context, context.CancelFunc, time.Duration) {
	promptTimeout := h.PromptTimeout()
	if promptTimeout > 0 {
		promptCtx, promptCancel := context.WithTimeout(ctx, promptTimeout)
		return promptCtx, promptCancel, promptTimeout
	}
	promptCtx, promptCancel := context.WithCancel(ctx)
	return promptCtx, promptCancel, promptTimeout
}

func (h *SessionHost) startPromptWatchdog(
	attempt *promptAttempt,
	promptCtx context.Context,
	viewerID string,
	reqID json.RawMessage,
	promptTimeout time.Duration,
) chan struct{} {
	promptDone := make(chan struct{})
	if promptTimeout > 0 {
		go h.watchPromptTimeout(attempt, promptCtx, promptDone, viewerID, reqID, promptTimeout)
	}
	return promptDone
}

// Guarded cancellation stops a captured process. Its monitor owns runtime
// activity even when local SDK completion arrives after restart. Never publish
// idle or overwrite that owner's status from this cancelled attempt.
func (h *SessionHost) markPromptDoneForAttempt(attempt *promptAttempt) {
	if attempt.guardedCancel.Load() {
		h.stopPromptActivityForAttempt(attempt)
		return
	}
	h.markPromptDone()
}

// markPromptDone is the single turn-end hook shared by normal completion,
// cancellation, and error (see finishPrompt / finishPromptCancelled /
// finishPromptAttemptWithError).
func (h *SessionHost) markPromptDone() {
	h.setStatus(HostReady, "")
	h.broadcastControl(MsgSessionPromptDone, nil)
	h.stopPromptActivityRereport()
	// Must run before the report below so the settling downgrade rides along on
	// the same activity callback instead of waiting for the next edge.
	h.reconcileHarnessWorkAtPromptTurnEnd()
	h.agentActivity.endTurn()
	h.reportActivity("idle")
}

func (h *SessionHost) startPromptActivityRereport() {
	interval := h.config.ActivityRereportInterval
	if interval <= 0 {
		return
	}
	ctx, cancel := context.WithCancel(h.lifecycleContext())
	h.promptCancelMu.Lock()
	if h.promptActivityCancel != nil {
		h.promptActivityCancel()
	}
	h.promptActivityCancel = cancel
	h.promptCancelMu.Unlock()

	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				h.reportActivity("prompting")
			}
		}
	}()
}

func (h *SessionHost) stopPromptActivityRereport() {
	h.promptCancelMu.Lock()
	cancel := h.promptActivityCancel
	h.promptActivityCancel = nil
	h.promptCancelMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (h *SessionHost) finishPrompt(
	attempt *promptAttempt,
	promptCtx context.Context,
	reqID json.RawMessage,
	info promptStartInfo,
	resp acpsdk.PromptResponse,
	err error,
	cancelRequested bool,
) {
	if err == nil {
		// A cancelled turn still spent the tokens its response reports.
		h.recordPromptTokenUsage(resp)
	}
	if cancelRequested {
		if err == nil {
			// Codex reports its tokens only through the rollout probe.
			h.scheduleProviderUsageProbe()
		}
		h.finishPromptCancelled(attempt, reqID, info)
		return
	}
	if err != nil {
		h.finishPromptAttemptWithError(attempt, promptCtx, reqID, info, err)
		return
	}
	if !attempt.completeWith(h, string(resp.StopReason), nil, func() { h.markPromptDoneForAttempt(attempt) }) {
		return
	}

	slog.Info("ACP: Prompt completed", "stopReason", string(resp.StopReason), "promptId", attempt.id)
	h.reportLifecycle("info", "ACP Prompt completed", attempt.logFields(map[string]interface{}{
		"stopReason": string(resp.StopReason),
		"duration":   time.Since(info.startedAt).String(),
		"promptId":   attempt.id,
	}))
	h.checkStderrForSilentErrors(resp.StopReason)
	h.broadcastPromptResponse(reqID, resp)
	// Codex and OpenCode expose their plan usage only outside the ACP stream;
	// sample it once per completed turn (session_host_usage_probe.go).
	h.scheduleProviderUsageProbe()
}

func (h *SessionHost) finishPromptAttemptWithError(attempt *promptAttempt, promptCtx context.Context, reqID json.RawMessage, info promptStartInfo, err error) {
	h.evictionDecisionMu.Lock()
	defer h.evictionDecisionMu.Unlock()
	h.finishPromptAttemptWithErrorLocked(attempt, promptCtx, reqID, info, err)
}

func (h *SessionHost) finishPromptAttemptWithErrorLocked(attempt *promptAttempt, promptCtx context.Context, reqID json.RawMessage, info promptStartInfo, err error) {
	var stateErr *agentStateError
	if errors.As(err, &stateErr) {
		h.reportAgentStateError(stateErr)
		h.broadcastMessage(h.marshalJSONRPCError(reqID, -32603, stateErr.Error()))
		attempt.completeWith(h, "error", stateErr, func() { h.markPromptDoneForAttempt(attempt) })
		return
	}
	if errors.Is(promptCtx.Err(), context.DeadlineExceeded) {
		if h.parkPromptCrashForEviction("prompt_deadline", func() {
			h.finishPromptAttemptWithError(attempt, promptCtx, reqID, info, err)
		}, attempt) {
			return
		}
		errMsg := "Prompt cancelled (context deadline exceeded)"
		if info.timeout > 0 {
			errMsg = fmt.Sprintf("Prompt timed out after %s", info.timeout)
		}
		slog.Warn("ACP Prompt timed out", "error", err)
		h.reportLifecycle("warn", "ACP Prompt timed out", map[string]interface{}{
			"error":    errMsg,
			"duration": time.Since(info.startedAt).String(),
		})
		h.broadcastMessage(h.marshalJSONRPCError(reqID, -32603, errMsg))
		attempt.completeWith(h, fatalErrorStopReason, err, func() {
			h.setStatus(HostError, errMsg)
			h.stopPromptActivityRereport()
			h.reportActivity("error")
		})
		return
	}

	if isCrashPromptError(err) && !errors.Is(promptCtx.Err(), context.DeadlineExceeded) {
		// An eviction's docker stop disconnects the agent before the stop returns.
		// That disconnect is the eviction, not a crash: no recovery, no verdict.
		if h.parkPromptCrashForEviction("prompt_disconnected", func() {
			h.finishPromptAttemptWithError(attempt, promptCtx, reqID, info, err)
		}, attempt) {
			return
		}
		agentType, stderr, proc, missing, _, ok := h.beginCrashRecoveryWithPrerequisites(reqID, info.viewerID, info.recovery)
		if ok {
			slog.Warn("ACP Prompt failed because agent disconnected; deferring to crash recovery", "error", err, "agentType", agentType)
			h.reportLifecycle("warn", "ACP agent crashed during prompt; attempting LoadSession recovery", map[string]interface{}{
				"agentType": agentType,
				"duration":  time.Since(info.startedAt).String(),
				"error":     err.Error(),
			})
			h.broadcastAgentStatus(StatusRecovering, agentType, "")
			h.reportActivity("recovering")
			if proc != nil {
				go h.stopCrashedProcessForRecovery(proc)
			}
			return
		}
		h.finishUnrecoverableCrashPrompt(attempt, reqID, info, agentType, stderr, missing, err)
		return
	}

	if limit := h.promptProviderLimit(err, credentialAttribution{CredentialReference: attempt.credentialReference, CredentialGeneration: attempt.credentialGeneration}); limit != nil {
		limit.PromptAttemptID = attempt.id
		limit.CredentialGeneration = attempt.credentialGeneration
		err = limit
	}
	errMsg := "agent_prompt_failed"
	if reasonCode := ClassifyPromptError(err); reasonCode != "" {
		errMsg = reasonCode
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(promptCtx.Err(), context.DeadlineExceeded) {
		if info.timeout > 0 {
			errMsg = fmt.Sprintf("Prompt timed out after %s", info.timeout)
		} else {
			errMsg = "Prompt cancelled (context deadline exceeded)"
		}
	}
	fields := map[string]interface{}{
		"error":    errMsg,
		"duration": time.Since(info.startedAt).String(),
	}
	// An unclassified failure used to report only agent_prompt_failed, so the
	// 2026-10-31 Vertex rejection of a sam-mcp tool schema was visible only in the
	// node journal. Carry the agent's own error, redacted and bounded, so platform
	// logs say why. Classified failures keep the bare code (ClassifyPromptFailure).
	logArgs := []any{"reason", errMsg}
	if errMsg == "agent_prompt_failed" {
		detail := promptFailureDetail(err)
		fields["detail"] = detail
		logArgs = append(logArgs, "detail", detail)
	}
	slog.Warn("ACP Prompt failed (non-fatal)", logArgs...)
	h.reportLifecycle("warn", "ACP Prompt failed", fields)
	h.broadcastMessage(h.marshalJSONRPCError(reqID, -32603, errMsg))
	attempt.completeWith(h, "error", err, func() { h.markPromptDoneForAttempt(attempt) })
}

// finishPromptWithError preserves the focused-test seam used by the crash
// recovery suite. Production prompt execution always supplies the accepted
// attempt explicitly through finishPromptAttemptWithError.
func (h *SessionHost) finishPromptWithError(promptCtx context.Context, reqID json.RawMessage, info promptStartInfo, err error) {
	h.promptMu.Lock()
	attempt := h.promptAttempt
	if attempt == nil {
		attempt = &promptAttempt{
			id:        atomic.AddUint64(&h.promptSeq, 1),
			startedAt: info.startedAt,
			done:      make(chan struct{}),
			rpcDone:   make(chan struct{}),
		}
		if attr, ok := h.credentialAttributionSnapshot(); ok {
			attempt.credentialGeneration = attr.CredentialGeneration
			attempt.credentialReference = attr.CredentialReference
		}
		h.promptAttempt = attempt
	}
	h.promptMu.Unlock()
	h.finishPromptAttemptWithError(attempt, promptCtx, reqID, info, err)
}

func (h *SessionHost) finishUnrecoverableCrashPrompt(attempt *promptAttempt, reqID json.RawMessage, info promptStartInfo, agentType, stderr string, missing []string, err error) {
	if agentType == "" {
		agentType = "unknown"
	}
	message := "Agent process disconnected during prompt and cannot be recovered automatically"
	slog.Warn("ACP Prompt failed because agent disconnected and recovery is unavailable",
		"error", err, "agentType", agentType)
	h.reportLifecycle("warn", "ACP agent disconnected during prompt without LoadSession recovery", map[string]interface{}{
		"agentType":                    agentType,
		"duration":                     time.Since(info.startedAt).String(),
		"error":                        err.Error(),
		"missingRecoveryPrerequisites": missing,
	})
	// promptReqID gets a defensive copy because crashRecoverySnapshot stores the slice;
	// marshalJSONRPCError serialises reqID immediately so no copy needed.
	h.broadcastAgentCrashReport(h.crashReport(crashRecoverySnapshot{
		stderr:      stderr,
		agentType:   agentType,
		promptReqID: append(json.RawMessage(nil), reqID...),
	}, false, fmt.Sprintf("LoadSession recovery is unavailable; missing prerequisites: %s", strings.Join(missing, ", "))))
	h.broadcastMessage(h.marshalJSONRPCError(reqID, -32603, message))
	h.setStatus(HostError, message)
	h.broadcastAgentStatus(StatusError, agentType, message)
	attempt.completeWith(h, fatalErrorStopReason, fmt.Errorf("%s: %w", message, err), func() {
		h.stopPromptActivityRereport()
		h.reportActivity("error")
	})
}

func (h *SessionHost) broadcastPromptResponse(reqID json.RawMessage, resp acpsdk.PromptResponse) {
	result, _ := json.Marshal(resp)
	response := map[string]interface{}{
		"jsonrpc": "2.0",
		"id":      json.RawMessage(reqID),
		"result":  json.RawMessage(result),
	}
	data, _ := json.Marshal(response)
	h.broadcastMessage(data)
}

func (h *SessionHost) notifyPromptComplete(stopReason string, err error) {
	h.promptMu.Lock()
	attempt := h.promptAttempt
	h.promptMu.Unlock()
	if attempt != nil {
		attempt.complete(h, stopReason, err)
		return
	}
	if cb := h.config.OnPromptComplete; cb != nil {
		go cb(stopReason, err)
	}
}
