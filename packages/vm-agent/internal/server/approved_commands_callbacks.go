package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// A persisted workspace token may be needed before its SessionHost is restored.
// Never fall back to a node token or another workspace's configured credential.
func (s *Server) approvedCommandToken(workspace string) string {
	if token, exists := s.lookupWorkspaceCallbackToken(workspace); exists {
		return token
	}
	if s.store != nil {
		if meta, err := s.store.GetWorkspaceMetadata(workspace); err == nil && meta != nil && meta.CallbackToken != "" {
			return meta.CallbackToken
		}
	}
	if workspace == s.config.WorkspaceID {
		return s.config.CallbackToken
	}
	return ""
}
func (s *Server) approvedCommandCallback(ctx context.Context, snapshot approvedCommandSnapshot, action string, payload any) ([]byte, int, error) {
	token := s.approvedCommandToken(snapshot.WorkspaceID)
	claims, ok := decodeCallbackTokenClaims(token)
	if !ok || claims.Scope != "workspace" || claims.Workspace != snapshot.WorkspaceID || claims.CallbackGeneration == "" || claims.CallbackGeneration != snapshot.Generation {
		return nil, http.StatusGone, nil
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, 0, err
	}
	timeout := time.Duration(secretExecLimit("APPROVED_COMMAND_CALLBACK_TIMEOUT_MS", defaultApprovedCallbackTimeoutMs)) * time.Millisecond
	attempt, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	path := "/api/workspaces/" + url.PathEscape(snapshot.WorkspaceID) + "/approved-commands/" + url.PathEscape(snapshot.Result.RunID) + "/" + action
	req, err := http.NewRequestWithContext(attempt, http.MethodPost, strings.TrimRight(s.config.ControlPlaneURL, "/")+path, bytes.NewReader(raw))
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	client := s.controlPlaneHTTPClient(timeout)
	// A callback must never follow a redirect with a credential or launch body.
	copyClient := *client
	copyClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	response, err := copyClient.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, int64(secretExecLimit("APPROVED_COMMAND_BODY_BYTES", defaultSecretExecBodyBytes))+1))
	if len(body) > secretExecLimit("APPROVED_COMMAND_BODY_BYTES", defaultSecretExecBodyBytes) {
		return nil, http.StatusBadGateway, nil
	}
	return body, response.StatusCode, err
}
func (s *Server) authorizeApprovedCommand(ctx context.Context, snapshot approvedCommandSnapshot, input approvedCommandAuthorization) (approvedCommandLaunch, bool) {
	body, status, err := s.approvedCommandCallback(ctx, snapshot, "authorize", input)
	if err != nil || status != http.StatusOK {
		return approvedCommandLaunch{}, false
	}
	var launch approvedCommandLaunch
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if dec.Decode(&launch) != nil || !launch.Allowed {
		return approvedCommandLaunch{}, false
	}
	var extra any
	if dec.Decode(&extra) != io.EOF {
		return approvedCommandLaunch{}, false
	}
	return launch, true
}
func (s *Server) finishApprovedCommand(ctx context.Context, snapshot approvedCommandSnapshot) approvedCommandSnapshot {
	// By default three persisted attempts, each at most 10s, separated by
	// 5s: <=40s total. After exhaustion the API must reconcile retained VM status;
	// never rerun a command to repair a missing completion acknowledgement.
	attempts := secretExecLimit("APPROVED_COMMAND_CALLBACK_MAX_ATTEMPTS", defaultApprovedCallbackMaxAttempts)
	for ctx.Err() == nil && !snapshot.FinishTerminal && !snapshot.FinishReported && snapshot.FinishAttempts < attempts {
		snapshot.FinishAttempts++
		if !s.persistApprovedCommand(snapshot) {
			return snapshot
		}
		body, status, err := s.approvedCommandCallback(ctx, snapshot, "finish", snapshot.Result)
		if err == nil && status == http.StatusOK {
			var ack struct {
				OK bool `json:"ok"`
			}
			if json.Unmarshal(body, &ack) == nil && ack.OK {
				snapshot.FinishReported = true
				break
			}
		}
		if err == nil && status >= 400 && status < 500 {
			snapshot.FinishTerminal = true // terminal for this run, never node-wide
			break
		}
		// Do not log bodies: authorize may contain a secret, and callback errors can
		// reflect request data. The fixed diagnostic and status are sufficient here.
		slog.Warn("Approved command finish not acknowledged", "runId", snapshot.Result.RunID, "status", status, "attempt", snapshot.FinishAttempts)
		if snapshot.FinishAttempts < attempts {
			delay := time.NewTimer(time.Duration(secretExecLimit("APPROVED_COMMAND_CALLBACK_RETRY_MS", defaultApprovedCallbackRetryMs)) * time.Millisecond)
			select {
			case <-delay.C:
			case <-ctx.Done():
				delay.Stop()
				return snapshot
			case <-s.done:
				delay.Stop()
				return snapshot
			}
		}
	}
	s.persistApprovedCommand(snapshot)
	return snapshot
}

// Recover only reports retained terminal outcomes; it never replays execution.
// Startup has already atomically marked active jobs interrupted. Pagination
// bounds memory, while the recovery attempt's deadline bounds total work.
func (s *Server) startApprovedCommandRecovery() {
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(secretExecLimit("APPROVED_COMMAND_RECOVERY_TIMEOUT_MS", defaultApprovedRecoveryTimeoutMs))*time.Millisecond)
	s.approvedRecoveryCancel = cancel
	s.approvedRecoveryDone = make(chan struct{})
	go func() { defer close(s.approvedRecoveryDone); defer cancel(); s.recoverApprovedCommands(ctx) }()
}
func (s *Server) recoverApprovedCommands(ctx context.Context) {
	after := ""
	for ctx.Err() == nil {
		jobs, err := s.store.ListJobsByKindAfter(approvedCommandKind, after, secretExecLimit("APPROVED_COMMAND_RECOVERY_BATCH_SIZE", defaultApprovedRecoveryBatchSize))
		if err != nil {
			slog.Warn("Approved command recovery unavailable")
			return
		}
		if len(jobs) == 0 {
			return
		}
		for _, job := range jobs {
			if ctx.Err() != nil {
				return
			}
			select {
			case <-s.done:
				return
			default:
			}
			after = job.ID
			s.approvedCommandsMu.Lock()
			if s.approvedCommands[job.ID] != nil {
				s.approvedCommandsMu.Unlock()
				continue
			}
			current, readErr := s.store.GetJob(job.ID)
			s.approvedCommandsMu.Unlock()
			if readErr != nil || current == nil {
				continue
			}
			snapshot, err := approvedSnapshot(current)
			if err != nil || snapshot.FinishReported || snapshot.Result.Status == "running" {
				continue
			}
			s.finishApprovedCommand(ctx, snapshot)
		}
	}
}
