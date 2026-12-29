package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"
)

const (
	defaultSnapshotTotalBudgetBytes    int64         = 100 * 1024 * 1024
	defaultSnapshotEntryThresholdBytes int64         = 50 * 1024 * 1024
	defaultSnapshotTransferIdleTimeout time.Duration = 30 * time.Second
	defaultSnapshotInventoryMaxBytes   int64         = 32 * 1024 * 1024
	defaultSnapshotMaxArchiveEntries                 = 100_000
)

type snapshotPrepareResponse struct {
	ExpiresAt  string `json:"expiresAt"`
	Generation string `json:"generation"`
	Config     struct {
		TotalBudgetBytes      int64 `json:"totalBudgetBytes"`
		EntryThresholdBytes   int64 `json:"entryThresholdBytes"`
		TransferIdleTimeoutMs int64 `json:"transferIdleTimeoutMs"`
		JSONBodyMaxBytes      int64 `json:"jsonBodyMaxBytes"`
		// HomeCompression is what the control plane accepts for the HOME archive. An older one
		// sends nothing and gets a plain tar.
		HomeCompression string `json:"homeCompression"`
		// UncompressedMaxBytes limits the archive's contents before compression.
		UncompressedMaxBytes int64 `json:"uncompressedMaxBytes"`
	} `json:"config"`
	Upload struct {
		Home string `json:"home"`
		WIP  string `json:"wip"`
	} `json:"upload"`
	DirectUpload struct {
		Home string `json:"home"`
		WIP  string `json:"wip"`
	} `json:"directUpload"`
}

type snapshotRestoreResponse struct {
	Available   bool              `json:"available"`
	Reason      string            `json:"reason,omitempty"`
	Status      string            `json:"status,omitempty"`
	Degradation string            `json:"degradation,omitempty"`
	BaseCommit  string            `json:"baseCommit,omitempty"`
	Manifest    *snapshotManifest `json:"manifest,omitempty"`
	Config      struct {
		TotalBudgetBytes      int64 `json:"totalBudgetBytes"`
		EntryThresholdBytes   int64 `json:"entryThresholdBytes"`
		TransferIdleTimeoutMs int64 `json:"transferIdleTimeoutMs"`
		UncompressedMaxBytes  int64 `json:"uncompressedMaxBytes"`
	} `json:"config"`
	Download struct {
		Home     string `json:"home"`
		WIP      string `json:"wip"`
		Manifest string `json:"manifest"`
	} `json:"download"`
}

type snapshotManifest struct {
	Version                  int                    `json:"version"`
	ChatSessionID            string                 `json:"chatSessionId"`
	WorkspaceID              string                 `json:"workspaceId"`
	AgentSessionID           string                 `json:"agentSessionId,omitempty"`
	AcpSessionID             string                 `json:"acpSessionId,omitempty"`
	AgentType                string                 `json:"agentType,omitempty"`
	WorkspaceMutationFenceID string                 `json:"workspaceMutationFenceId,omitempty"`
	HarnessResumeMode        string                 `json:"harnessResumeMode,omitempty"`
	BaseCommit               string                 `json:"baseCommit,omitempty"`
	Git                      *snapshotGitMetadata   `json:"git,omitempty"`
	Status                   string                 `json:"status"`
	Degradation              string                 `json:"degradation"`
	Skipped                  []snapshotSkippedEntry `json:"skipped"`
	// Omitted lists non-regular entries (links, sockets, FIFOs, devices) the snapshot did not
	// contain because restore cannot recreate them. They do not degrade the snapshot.
	Omitted      []snapshotOmittedEntry `json:"omitted,omitempty"`
	OmittedCount int                    `json:"omittedCount,omitempty"`
	// LeftOut lists files that were not saved, important ones first, then largest first.
	// They do not degrade the snapshot. The list is bounded; LeftOutCount is the full number.
	LeftOut      []snapshotLeftOutEntry      `json:"leftOut,omitempty"`
	LeftOutCount int                         `json:"leftOutCount,omitempty"`
	Artifacts    map[string]snapshotArtifact `json:"artifacts"`
	CreatedAt    string                      `json:"createdAt"`
}

type snapshotSkippedEntry struct {
	Path      string `json:"path"`
	Reason    string `json:"reason"`
	SizeBytes int64  `json:"sizeBytes,omitempty"`
	// omittedKind marks an entry applySnapshotOmittedEntries moves to manifest.Omitted.
	omittedKind string
}

type snapshotOmittedEntry struct {
	Path string `json:"path"`
	Kind string `json:"kind"`
}

type snapshotArtifact struct {
	SizeBytes int64  `json:"sizeBytes"`
	SHA256    string `json:"sha256,omitempty"`
	// Compression and UncompressedBytes are set only for a compressed HOME archive.
	Compression       string `json:"compression,omitempty"`
	UncompressedBytes int64  `json:"uncompressedBytes,omitempty"`
}

type sessionSnapshotHandlerInput struct {
	runtimeContract        *sessionRuntimeContract
	workspaceID            string
	sessionID              string
	chatSessionID          string
	runtimeName            string
	runtime                *WorkspaceRuntime
	callbackToken          string
	agentType              string
	background             bool
	workspaceCallbackToken string
	acpSessionID           string
	freshHarnessExpected   bool
	containerTarget        *containerSnapshotTarget
	// quiescence, when set, is re-checked immediately before completion. The capture is
	// reported quiesced only if it passes: the source never ran and nothing else wrote.
	quiescence func(context.Context) error
	// finalEvictionCapture reports a degraded capture as failed instead of completing it.
	// The eviction's pre-stop generation always exists by then, a degraded capture is never
	// quiesced, and completing it would delete that generation's artifacts.
	finalEvictionCapture bool
	// purpose is what the control plane asked for: "sleep" (the capture a sleep waits on) or
	// "checkpoint" (an idle or operator checkpoint). It only labels the step trace. An older
	// control plane sends none, which keeps the previous "sleep" label.
	purpose string
	// captureLock is the chat's snapshot lock, already held, for a background sleep capture.
	captureLock sessionSnapshotLock
}

func writeSnapshotPending(w http.ResponseWriter, accepted bool) {
	writeJSON(w, http.StatusAccepted, map[string]interface{}{
		"status":   "pending",
		"accepted": accepted,
	})
}

func (s *Server) sessionSnapshotHandlerInput(w http.ResponseWriter, r *http.Request, restoring bool) (*sessionSnapshotHandlerInput, bool) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	if workspaceID == "" || sessionID == "" {
		writeError(w, http.StatusBadRequest, "workspaceId and sessionId are required")
		return nil, false
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return nil, false
	}
	var body struct {
		RuntimeContract        *sessionRuntimeContract `json:"runtimeContract"`
		ChatSessionID          string                  `json:"chatSessionId"`
		Runtime                string                  `json:"runtime"`
		AgentType              string                  `json:"agentType"`
		WorkspaceCallbackToken string                  `json:"workspaceCallbackToken"`
		Background             bool                    `json:"background"`
		FreshHarnessExpected   bool                    `json:"freshHarnessExpected,omitempty"`
		Purpose                string                  `json:"purpose,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return nil, false
	}
	body.ChatSessionID = strings.TrimSpace(body.ChatSessionID)
	if body.ChatSessionID == "" {
		writeError(w, http.StatusBadRequest, "chatSessionId is required")
		return nil, false
	}
	// Validate routing before accepting callback credentials or touching files.
	if restoring {
		if err := s.initializeStandaloneRestoreSession(workspaceID, sessionID, body.ChatSessionID, body.Runtime); err != nil {
			writeError(w, http.StatusConflict, err.Error())
			return nil, false
		}
		if err := s.validateSessionRestoreIdentity(workspaceID, sessionID, body.ChatSessionID, strings.TrimSpace(body.AgentType)); err != nil {
			writeError(w, http.StatusConflict, err.Error())
			return nil, false
		}
	}
	var captureLock sessionSnapshotLock
	handedOver := false
	purpose := strings.TrimSpace(body.Purpose)
	if !restoring && body.Background && purpose == snapshotPurposeSleep {
		if err := s.requireWorkspaceNotEvicting(workspaceID); err != nil {
			writeError(w, http.StatusConflict, err.Error())
			return nil, false
		}
		// A running capture of this chat also holds the workspace lifecycle lock that binding
		// needs, often for longer than the caller waits. Say so now: a sleep asks again. Nobody
		// repeats a checkpoint, so that one waits for its turn.
		lock := s.sessionSnapshotLock(body.ChatSessionID)
		if !lock.TryLock() {
			writeSnapshotPending(w, false)
			return nil, false
		}
		captureLock = lock
		defer func() {
			if !handedOver {
				lock.Unlock()
			}
		}()
	}
	if !restoring {
		if status, err := s.bindHibernateRequestRuntime(r.Context(), workspaceID, body.ChatSessionID, body.WorkspaceCallbackToken); err != nil {
			writeError(w, status, err.Error())
			return nil, false
		}
	}
	runtime, ok := s.getWorkspaceRuntime(workspaceID)
	if !ok {
		writeError(w, http.StatusNotFound, "workspace not found")
		return nil, false
	}
	if restoring {
		if err := body.RuntimeContract.validate(runtime.ProjectID, strings.TrimSpace(body.AgentType)); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return nil, false
		}
	}
	callbackToken := s.callbackTokenForWorkspace(workspaceID)
	if restoring && strings.TrimSpace(body.WorkspaceCallbackToken) != "" {
		callbackToken = strings.TrimSpace(body.WorkspaceCallbackToken)
	}
	if callbackToken == "" {
		writeError(w, http.StatusConflict, "workspace callback token unavailable")
		return nil, false
	}
	acpSessionID := ""
	if s.agentSessions != nil {
		if session, exists := s.agentSessions.Get(workspaceID, sessionID); exists {
			acpSessionID = strings.TrimSpace(session.AcpSessionID)
		}
	}
	handedOver = true
	return &sessionSnapshotHandlerInput{
		runtimeContract:        body.RuntimeContract,
		workspaceID:            workspaceID,
		sessionID:              sessionID,
		chatSessionID:          body.ChatSessionID,
		runtimeName:            body.Runtime,
		runtime:                runtime,
		callbackToken:          callbackToken,
		agentType:              strings.TrimSpace(body.AgentType),
		background:             body.Background,
		workspaceCallbackToken: strings.TrimSpace(body.WorkspaceCallbackToken),
		acpSessionID:           acpSessionID,
		freshHarnessExpected:   body.FreshHarnessExpected,
		purpose:                purpose,
		captureLock:            captureLock,
	}, true
}

func (s *Server) handleHibernateAgentSession(w http.ResponseWriter, r *http.Request) {
	input, ok := s.sessionSnapshotHandlerInput(w, r, false)
	if !ok {
		return
	}
	if input.background {
		accepted := true
		if input.captureLock != nil {
			s.runBackgroundSessionSnapshot(input, input.captureLock)
		} else {
			accepted = s.startBackgroundSessionSnapshot(input)
		}
		writeSnapshotPending(w, accepted)
		return
	}
	result, err := s.captureSessionSnapshot(r.Context(), input)
	if errors.Is(err, errWorkspaceEvicting) {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) hibernateSessionSnapshot(ctx context.Context, input *sessionSnapshotHandlerInput) (result map[string]interface{}, resultErr error) {
	ctx, timings := startLifecycleTimings(ctx, "prepare")
	var traceDegradation *snapshotTraceDegradation
	defer func() {
		s.finishSnapshotLifecycleTimings(timings, snapshotTraceOperation(input.purpose), input.runtime.ID, input.chatSessionID, input.callbackToken, resultErr, traceDegradation)
	}()
	runtime := input.runtime
	sessionID, chatSessionID := input.sessionID, input.chatSessionID
	runtimeName, callbackToken := input.runtimeName, input.callbackToken

	prepare, err := s.prepareSnapshot(ctx, runtime.ID, sessionID, chatSessionID, runtimeName, callbackToken)
	if err != nil {
		return nil, err
	}
	progress := newSnapshotProgressReporter(s, runtime.ID, chatSessionID, prepare.Generation, callbackToken)
	progress.Report(ctx, "prepared")
	totalBudget := choosePositiveInt64(prepare.Config.TotalBudgetBytes, defaultSnapshotTotalBudgetBytes)
	entryThreshold := choosePositiveInt64(prepare.Config.EntryThresholdBytes, defaultSnapshotEntryThresholdBytes)
	idleTimeout := choosePositiveDurationMs(prepare.Config.TransferIdleTimeoutMs, defaultSnapshotTransferIdleTimeout)
	manifest := snapshotManifest{
		Version:        1,
		ChatSessionID:  chatSessionID,
		WorkspaceID:    runtime.ID,
		AgentSessionID: sessionID,
		Status:         "available",
		Degradation:    "none",
		Skipped:        []snapshotSkippedEntry{},
		Artifacts:      map[string]snapshotArtifact{},
		CreatedAt:      time.Now().UTC().Format(time.RFC3339),
	}
	s.populateSnapshotHarnessIdentity(&manifest, runtime.ID, sessionID, input.acpSessionID, input.agentType)
	agentContextSkipped := false
	// An explicitly expected new harness does not skip user data. Its mode is
	// granted only after the ordinary complete HOME/WIP capture below succeeds.
	freshHarnessCapture := manifest.AcpSessionID == "" && manifest.AgentType != "" && input.freshHarnessExpected
	if !freshHarnessCapture && (manifest.AcpSessionID == "" || manifest.AgentType == "") {
		manifest.AcpSessionID = ""
		manifest.AgentType = ""
		agentContextSkipped = true
		manifest.Skipped = append(manifest.Skipped, snapshotSkippedEntry{
			Path:   "agent-context",
			Reason: "resumable agent session identity unavailable",
		})
	}
	workDir := standaloneWorkspaceWorkDir(runtime, s.config.WorkspaceDir, s.config.ContainerWorkDir)
	// A caller-frozen container target is authoritative: eviction pins the exact
	// Docker identity it snapshots. Otherwise devcontainer workspaces resolve one.
	snapshotTarget := input.containerTarget
	if snapshotTarget == nil && !s.config.IsStandaloneMode() {
		snapshotTarget, err = s.resolveContainerSnapshotTarget(ctx, runtime)
		if err != nil {
			return nil, newSnapshotResolveError(prepare.Generation, err)
		}
	}
	if snapshotTarget != nil {
		workDir = snapshotTarget.workDir
	}
	capture := snapshotArtifactCapture{server: s, target: snapshotTarget, workDir: workDir, token: callbackToken, prepare: prepare, threshold: entryThreshold, budget: totalBudget, idleTimeout: idleTimeout, progress: progress, manifest: &manifest, homeLimits: snapshotCaptureHomeLimits(prepare, entryThreshold, totalBudget),
		conversation: snapshotConversation{agentType: manifest.AgentType, acpSessionID: manifest.AcpSessionID}}
	homeCaptureFailed, wipCaptureFailed := capture.capture(ctx)
	applySnapshotOmittedEntries(&manifest)
	if homeCaptureFailed && wipCaptureFailed {
		manifest.Degradation = "transcript-only"
		manifest.Status = "degraded"
	} else if homeCaptureFailed {
		manifest.Degradation = "home-skipped"
		manifest.Status = "degraded"
	} else if wipCaptureFailed {
		manifest.Degradation = "wip-skipped"
		manifest.Status = "degraded"
	}
	if agentContextSkipped && manifest.Degradation == "none" {
		// Both artifacts were captured but the snapshot has no resumable harness
		// identity. Status flips to degraded below; a "none" degradation label
		// alongside that would be misleading, so record a distinct reason. A more
		// severe artifact-based degradation, if set above, takes precedence.
		manifest.Degradation = "agent-context-skipped"
	}
	if len(manifest.Skipped) > 0 && manifest.Degradation == "none" {
		manifest.Degradation = "entries-skipped"
	}
	if len(manifest.Skipped) > 0 && manifest.Status == "available" {
		manifest.Status = "degraded"
	}
	finalizeFreshHarnessCapture(&manifest, freshHarnessCapture)
	if input.freshHarnessExpected && manifest.Status == "available" && manifest.Degradation == "none" {
		manifest.WorkspaceMutationFenceID = s.bindStartupPreservationCapture(input.workspaceID, input.sessionID, prepare.Generation)
		if manifest.WorkspaceMutationFenceID == "" {
			return nil, fmt.Errorf("startup workspace mutation fence is unavailable")
		}
	}
	// Sanitize before bounding, so truncation can never cut a URL in half and hide its query
	// string from the sanitizer.
	sanitizeSnapshotManifestDiagnostics(&manifest)
	manifest.Skipped = boundSnapshotSkippedEntries(manifest.Skipped, snapshotSkippedEntriesBudget(prepare))
	traceDegradation = snapshotDegradationForTrace(manifest, capture.failedPhase)
	nextLifecyclePhase(ctx, "complete")
	if input.finalEvictionCapture && manifest.Status != "available" {
		return nil, &sessionSnapshotCaptureError{generation: prepare.Generation, err: fmt.Errorf("final eviction capture is %s (%s); keeping the pre-stop capture", manifest.Status, manifest.Degradation)}
	}
	quiesced := false
	if input.quiescence != nil && manifest.Status == "available" {
		if err := input.quiescence(ctx); err != nil {
			slog.Warn("Snapshot source was not quiesced; reporting an ordinary capture", "workspaceId", runtime.ID, "chatSessionId", chatSessionID, "generation", prepare.Generation, "error", err)
		} else {
			quiesced = true
		}
	}
	err = s.completeSnapshot(ctx, runtime.ID, sessionID, chatSessionID, runtimeName, prepare.Generation, callbackToken, manifest, quiesced)
	if err != nil {
		return nil, &sessionSnapshotCaptureError{generation: prepare.Generation, err: err}
	}
	return map[string]interface{}{"status": manifest.Status, "degradation": manifest.Degradation, "skipped": manifest.Skipped, "quiesced": quiesced}, nil
}

func finalizeFreshHarnessCapture(manifest *snapshotManifest, expected bool) {
	if !expected {
		return
	}
	if completeFreshHarnessSnapshot(manifest) {
		manifest.HarnessResumeMode = "fresh"
		return
	}
	// Retain successfully captured partial artifacts through the ordinary
	// degraded contract; incomplete data never carries fresh-harness authority.
	manifest.AcpSessionID, manifest.AgentType = "", ""
	manifest.Status = "degraded"
	if manifest.Degradation == "none" {
		manifest.Degradation = "agent-context-skipped"
	}
	manifest.Skipped = append(manifest.Skipped, snapshotSkippedEntry{Path: "agent-context", Reason: "resumable agent session identity unavailable"})
}

func (s *Server) snapshotDownload(ctx context.Context, downloadPath, token string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, absoluteControlPlaneURL(s.config.ControlPlaneURL, downloadPath), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := s.snapshotDownloadClient().Do(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		// The error text is small. A server that stops sending it must not hold the wake.
		body, _ := io.ReadAll(io.LimitReader(newIdleReader(res.Body, defaultSnapshotTransferIdleTimeout), 64*1024))
		_ = res.Body.Close()
		return nil, fmt.Errorf("artifact download failed HTTP %d: %s", res.StatusCode, strings.TrimSpace(string(body)))
	}
	return res, nil
}

// snapshotDownloadClient is the client a wake downloads a save with. http.Client.Timeout also
// covers reading the body, so the callback timeout (30s) would cut off any save that takes longer
// to download, however steadily it arrives. A download may instead run as long as the snapshot
// operation timeout, like the upload, and idleReader stops one that stalls. The wake's own
// deadline still covers the downloads together with everything else the wake does.
func (s *Server) snapshotDownloadClient() *http.Client {
	return s.controlPlaneHTTPClient(s.sessionSnapshotOperationTimeout())
}

func absoluteControlPlaneURL(base, path string) string {
	if strings.HasPrefix(path, "http://") || strings.HasPrefix(path, "https://") {
		return path
	}
	return strings.TrimRight(base, "/") + path
}

type idleReader struct {
	reader      io.Reader
	idleTimeout time.Duration
}

func newIdleReader(reader io.Reader, idleTimeout time.Duration) io.Reader {
	return &idleReader{reader: reader, idleTimeout: idleTimeout}
}

func (r *idleReader) Read(p []byte) (int, error) {
	type result struct {
		n   int
		err error
	}
	ch := make(chan result, 1)
	go func() {
		n, err := r.reader.Read(p)
		ch <- result{n: n, err: err}
	}()
	select {
	case res := <-ch:
		return res.n, res.err
	case <-time.After(r.idleTimeout):
		return 0, fmt.Errorf("snapshot transfer stalled for %s", r.idleTimeout)
	}
}

func choosePositiveInt64(value, fallback int64) int64 {
	if value > 0 {
		return value
	}
	return fallback
}

func choosePositiveDurationMs(value int64, fallback time.Duration) time.Duration {
	if value > 0 {
		return time.Duration(value) * time.Millisecond
	}
	return fallback
}
