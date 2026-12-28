package machine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/sysinfo"
)

const (
	maxCreateBody = 4 << 20
	// A large clone happens inside the create call. SAM gives up on a workspace before this.
	handOverTimeout = 45 * time.Minute
	// How long the first workspaces wait for the shared agents. Without them a workspace installs
	// its own Claude Code, but cannot run Codex.
	preparedTimeout = 5 * time.Minute
)

// server is what SAM reaches through the tunnel. It creates and deletes slots itself and hands
// every other workspace request to that workspace's agent, which checks the caller's token again.
type server struct {
	id    *Identity
	cp    *controlPlane
	slots *slotManager
	jwt   *auth.JWTValidator
	// base outlives requests: creating a workspace continues after its request is answered.
	base context.Context
}

func (s *server) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		reply(w, http.StatusOK, map[string]string{"status": "healthy"})
	})
	mux.HandleFunc("GET /workspaces", s.node(s.listWorkspaces))
	mux.HandleFunc("POST /workspaces", s.createWorkspace)
	mux.HandleFunc("DELETE /workspaces/{workspaceId}", s.deleteWorkspace)
	mux.HandleFunc("DELETE /workspaces/{workspaceId}/physical-deletion", s.deleteWorkspace)
	mux.HandleFunc("POST /workspaces/{workspaceId}/restart", s.restartWorkspace)
	mux.HandleFunc("POST /workspaces/{workspaceId}/rebuild", s.restartWorkspace)
	mux.HandleFunc("GET /system-info", s.node(s.systemInfo))
	mux.HandleFunc("GET /containers", s.node(func(w http.ResponseWriter, _ *http.Request) {
		reply(w, http.StatusOK, map[string]any{"containers": []any{}})
	}))
	mux.HandleFunc("GET /events", s.node(func(w http.ResponseWriter, _ *http.Request) {
		reply(w, http.StatusOK, map[string]any{"events": []any{}, "nextCursor": nil})
	}))
	// The two calls that deliver a chat's SAM tools token, which stays with this service (sam_tools.go).
	mux.HandleFunc("POST /workspaces/{workspaceId}/agent-sessions", s.sessionTools)
	mux.HandleFunc("POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/start", s.sessionTools)
	mux.HandleFunc("POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/stop", s.stopSession)
	mux.HandleFunc("POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/resume", s.resumeSession)
	mux.HandleFunc("/workspaces/{workspaceId}/{path...}", func(w http.ResponseWriter, r *http.Request) {
		s.proxy(w, r, r.PathValue("workspaceId"))
	})
	// These browser sockets name their workspace in the header the API sets, not in the path.
	for _, socket := range []string{"/agent/ws", "/boot-log/ws"} {
		mux.HandleFunc(socket, func(w http.ResponseWriter, r *http.Request) {
			s.proxy(w, r, strings.TrimSpace(r.Header.Get("X-SAM-Workspace-Id")))
		})
	}
	return mux
}

// node admits only SAM's node-wide management token.
func (s *server) node(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		claims, err := s.jwt.ValidateNodeManagementToken(bearer(r), "")
		if err != nil || claims.Workspace != "" {
			reply(w, http.StatusUnauthorized, map[string]string{"error": "node management token required"})
			return
		}
		next(w, r)
	}
}

// managed admits SAM's management token for exactly this workspace on this node.
func (s *server) managed(w http.ResponseWriter, r *http.Request, workspaceID string) *auth.Claims {
	claims, err := s.jwt.ValidateNodeManagementToken(bearer(r), workspaceID)
	routedNode := strings.TrimSpace(r.Header.Get("X-SAM-Node-Id"))
	if err != nil || workspaceID == "" {
		reply(w, http.StatusUnauthorized, map[string]string{"error": "invalid management token"})
		return nil
	}
	if (routedNode != "" && routedNode != s.id.NodeID) || strings.TrimSpace(r.Header.Get("X-SAM-Workspace-Id")) != workspaceID {
		reply(w, http.StatusForbidden, map[string]string{"error": "route mismatch"})
		return nil
	}
	return claims
}

func (s *server) proxy(w http.ResponseWriter, r *http.Request, workspaceID string) {
	slot := s.slots.get(workspaceID)
	if slot == nil || slot.Deleting {
		reply(w, http.StatusNotFound, map[string]string{"error": "workspace not found"})
		return
	}
	target := &url.URL{Scheme: "http", Host: s.slots.address(workspaceID)}
	(&httputil.ReverseProxy{
		Transport: s.slots.http.Transport,
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(target)
			p.Out.Host = p.In.Host
			for name, values := range p.In.Header {
				if strings.HasPrefix(name, "X-Forwarded-") {
					p.Out.Header[name] = values
				}
			}
		},
		FlushInterval: -1,
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			slog.Warn("machine: workspace agent did not answer", "workspaceId", workspaceID, "error", err)
			if recorder, ok := w.(*statusRecorder); ok {
				recorder.unanswered = true
			}
			reply(w, http.StatusBadGateway, map[string]string{"error": "workspace agent unavailable"})
		},
	}).ServeHTTP(w, r)
}

// sessionTools keeps a chat's SAM tools token out of its creation or start, then passes the call on.
// Only SAM's management token for the workspace may get that far: the call opens a listener and
// writes the slot's record. It goes in order with the workspace's chat stops and resumes
// (chatLifecycleLock).
func (s *server) sessionTools(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if s.managed(w, r, workspaceID) == nil {
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxCreateBody))
	if err != nil {
		reply(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "body too large"})
		return
	}
	sessionID := r.PathValue("sessionId")
	if sessionID == "" {
		var req struct {
			SessionID string `json:"sessionId"`
		}
		_ = json.Unmarshal(body, &req)
		sessionID = strings.TrimSpace(req.SessionID)
	}
	var before SlotSamTools
	var hadBefore bool
	if sessionID != "" {
		unlock, ok := s.slots.chatLifecycleLock(r.Context(), workspaceID)
		if !ok {
			reply(w, http.StatusServiceUnavailable, map[string]string{"error": "the call was abandoned"})
			return
		}
		defer unlock()
		if slot := s.slots.get(workspaceID); slot != nil {
			before, hadBefore = slot.SamTools[sessionID]
		}
	}
	if sessionID != "" {
		if body, err = s.slots.proxySessionTools(r.Context(), workspaceID, sessionID, body); err != nil {
			slog.Error("machine: chat not passed on: its SAM tools could not be recorded", "workspaceId", workspaceID, "sessionId", sessionID, "error", err)
			reply(w, http.StatusServiceUnavailable, map[string]string{"error": "the chat's tools could not be recorded"})
			return
		}
	}
	r.Body = io.NopCloser(bytes.NewReader(body))
	r.ContentLength = int64(len(body))
	r.Header.Del("Content-Length")
	answer := &statusRecorder{ResponseWriter: w}
	s.proxy(answer, r, workspaceID)
	// A lost answer may follow a chat the slot did make, which SAM's retry then finds with the
	// stand-in it already holds; only the slot's own refusal says the chat is not running.
	if sessionID != "" && answer.refused() {
		s.slots.refusedSessionTools(workspaceID, sessionID, before, hadBefore)
	}
}

// stopSession passes a chat's stop on, and once the slot's agent has stopped the chat, closes the
// chat's SAM tools listener here (stopSessionTools). Only SAM's management token for the workspace
// gets that far, as at the slot's agent. Deliveries, stops and resumes of the workspace's chats go one
// at a time (chatLifecycleLock), as at the slot's agent.
func (s *server) stopSession(w http.ResponseWriter, r *http.Request) {
	workspaceID, sessionID := r.PathValue("workspaceId"), r.PathValue("sessionId")
	if s.managed(w, r, workspaceID) == nil || !readBodyFirst(w, r) {
		return
	}
	unlock, ok := s.slots.chatLifecycleLock(r.Context(), workspaceID)
	if !ok {
		reply(w, http.StatusServiceUnavailable, map[string]string{"error": "the call was abandoned"})
		return
	}
	defer unlock()
	delivered := s.slots.stoppingSessionTools(workspaceID, sessionID)
	answer := &statusRecorder{ResponseWriter: w, keep: stopAnswerKept}
	s.proxy(answer, r, workspaceID)
	if answer.status >= 200 && answer.status < 300 && !answer.keptStopped() {
		s.slots.stopSessionTools(workspaceID, sessionID, delivered)
	}
}

// stopAnswerKept is how much of a stop's answer stopSession reads. The slot's agent answers a stop
// it did not carry out (a resume attempt that no longer owns the chat) with a short
// {"stopped":false}; a stop it did carry out answers with the chat's record, which has no such field.
const stopAnswerKept = 4 << 10

// resumeSession reopens a stopped chat's SAM tools listener before its resume reaches the slot, whose
// agent restores the chat with the address it already has. A resume the slot refuses stops it again.
// Only SAM's management token for the workspace gets that far, as at the slot's agent.
func (s *server) resumeSession(w http.ResponseWriter, r *http.Request) {
	workspaceID, sessionID := r.PathValue("workspaceId"), r.PathValue("sessionId")
	if s.managed(w, r, workspaceID) == nil || !readBodyFirst(w, r) {
		return
	}
	unlock, ok := s.slots.chatLifecycleLock(r.Context(), workspaceID)
	if !ok {
		reply(w, http.StatusServiceUnavailable, map[string]string{"error": "the call was abandoned"})
		return
	}
	defer unlock()
	delivered := s.slots.resumeSessionTools(r.Context(), workspaceID, sessionID)
	answer := &statusRecorder{ResponseWriter: w}
	s.proxy(answer, r, workspaceID)
	if delivered != "" && answer.refused() {
		s.slots.stopSessionTools(workspaceID, sessionID, delivered)
	}
}

// readBodyFirst reads a stop's or resume's body before the call waits for the chat's previous call
// (chatLifecycleLock). Go's server notices a caller that hung up only once the body has been read, so
// a call SAM abandoned while it waited would otherwise still go through.
func readBodyFirst(w http.ResponseWriter, r *http.Request) bool {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxCreateBody))
	if err != nil {
		reply(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "body too large"})
		return false
	}
	r.Body = io.NopCloser(bytes.NewReader(body))
	r.ContentLength = int64(len(body))
	return true
}

// statusRecorder remembers the status an answer was sent with, and whether the slot's agent sent it.
type statusRecorder struct {
	http.ResponseWriter
	status     int
	unanswered bool
	// keep is how many bytes of the answer to remember in kept.
	keep int
	kept []byte
}

// keptStopped: the slot's agent answered that it did not stop the chat ({"stopped":false}).
func (w *statusRecorder) keptStopped() bool {
	var answer struct {
		Stopped *bool `json:"stopped"`
	}
	return json.Unmarshal(w.kept, &answer) == nil && answer.Stopped != nil && !*answer.Stopped
}

// refused: the slot's agent itself answered with a failure.
func (w *statusRecorder) refused() bool {
	return !w.unanswered && w.status != 0 && (w.status < 200 || w.status >= 300)
}

func (w *statusRecorder) WriteHeader(status int) {
	if w.status == 0 {
		w.status = status
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *statusRecorder) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	if room := w.keep - len(w.kept); room > 0 {
		w.kept = append(w.kept, b[:min(room, len(b))]...)
	}
	return w.ResponseWriter.Write(b)
}

func (w *statusRecorder) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (s *server) createWorkspace(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxCreateBody))
	var req createRequest
	if err != nil || json.Unmarshal(body, &req) != nil || req.WorkspaceID == "" {
		reply(w, http.StatusBadRequest, map[string]string{"error": "workspaceId is required"})
		return
	}
	if s.managed(w, r, req.WorkspaceID) == nil {
		return
	}
	slot, created, err := s.slots.allocate(req)
	if err != nil {
		slog.Warn("machine: workspace refused", "workspaceId", req.WorkspaceID, "error", err)
		reply(w, http.StatusConflict, map[string]string{"error": err.Error()})
		return
	}
	if created {
		ctx, done := s.slots.beginStart(s.base, slot.WorkspaceID)
		go func() {
			defer done()
			s.provision(ctx, slot, body, r.Header.Clone())
		}()
	}
	reply(w, http.StatusAccepted, map[string]string{"workspaceId": slot.WorkspaceID, "status": "creating"})
}

// provision starts the slot and passes SAM's create call on. From then on the slot's agent reports
// to SAM itself; the supervisor reports only a failure that kept the agent from taking over.
func (s *server) provision(ctx context.Context, slot *Slot, body []byte, header http.Header) {
	defer s.slots.lock(slot.WorkspaceID)()
	// The whole deletion may have run before this got the lock. Without its record a slot would run
	// with nobody knowing it.
	if current := s.slots.get(slot.WorkspaceID); current == nil || current.Deleting {
		return
	}
	started := time.Now()
	select {
	case <-s.slots.prepared:
	case <-time.After(preparedTimeout):
	case <-ctx.Done():
	}
	if held := s.slots.startsHeld(); held != nil { // Docker may be away for a moment
		select {
		case <-held:
		case <-ctx.Done():
		}
	}
	err := ctx.Err()
	if err == nil {
		slot, err = s.slots.continueFiles(ctx, slot)
	}
	if err == nil {
		err = s.slots.start(ctx, slot)
	}
	if err == nil {
		slog.Info("machine: slot started", "workspaceId", slot.WorkspaceID, "ms", time.Since(started).Milliseconds())
		err = s.handOver(ctx, slot, body, header)
	}
	if err == nil {
		err = s.slots.change(slot.WorkspaceID, func(s *Slot) { s.HandedOver = true })
	}
	if err == nil {
		slog.Info("machine: workspace handed over", "workspaceId", slot.WorkspaceID, "filesKept", slot.HasFiles, "ms", time.Since(started).Milliseconds())
		return
	}
	slog.Error("machine: workspace could not start", "workspaceId", slot.WorkspaceID, "error", err)
	if ctx.Err() != nil {
		return // It is being deleted, or the service restarts and the next one reports the failure.
	}
	slot.Failure = err.Error()
	if err := s.slots.change(slot.WorkspaceID, func(s *Slot) { s.Failure = slot.Failure }); err != nil {
		slog.Error("machine: failure not recorded", "workspaceId", slot.WorkspaceID, "error", err)
	}
	if err := s.slots.giveUp(ctx, slot); err != nil {
		slog.Warn("machine: failed workspace still here, trying again", "workspaceId", slot.WorkspaceID, "error", err)
	}
}

func (s *server) handOver(ctx context.Context, slot *Slot, body []byte, header http.Header) error {
	ctx, cancel := context.WithTimeout(ctx, handOverTimeout)
	defer cancel()
	// A slot has no devcontainer to build, whatever profile the workspace was asked for.
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil {
		return err
	}
	fields["lightweight"] = json.RawMessage("true")
	body, err := json.Marshal(fields)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, slotURL(s.slots.address(slot.WorkspaceID), "/workspaces"), bytes.NewReader(body))
	if err != nil {
		return err
	}
	for _, name := range []string{"Authorization", "Content-Type", "X-Sam-Node-Id", "X-Sam-Workspace-Id"} {
		req.Header[name] = header.Values(name)
	}
	resp, err := s.slots.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	answer, _ := io.ReadAll(io.LimitReader(resp.Body, 2000))
	if resp.StatusCode/100 != 2 {
		return &statusError{resp.StatusCode, strings.TrimSpace(string(answer))}
	}
	return nil
}

type deletionIdentity struct {
	WorkspaceID              string `json:"workspaceId"`
	NodeID                   string `json:"nodeId"`
	NodeRuntimeIncarnationID string `json:"nodeRuntimeIncarnationId"`
	UserID                   string `json:"userId"`
	WorkspaceGeneration      string `json:"workspaceGeneration"`
}

func (s *server) deleteWorkspace(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	claims := s.managed(w, r, workspaceID)
	if claims == nil {
		return
	}
	var req struct {
		deletionIdentity
		DeletionMode          string `json:"deletionMode"`
		PreservationExpiresAt string `json:"preservationExpiresAt"`
	}
	if json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req) != nil || req.WorkspaceID != workspaceID {
		reply(w, http.StatusBadRequest, map[string]string{"error": "exact workspace deletion identity required"})
		return
	}
	if req.UserID == "" || req.UserID != claims.Subject || req.UserID != s.id.UserID ||
		req.NodeID != s.id.NodeID || req.NodeRuntimeIncarnationID != s.id.RuntimeIncarnationID {
		reply(w, http.StatusConflict, map[string]string{"error": "node deletion ownership or incarnation mismatch"})
		return
	}
	// An automatic deletion puts a chat to sleep, and only while SAM's snapshot of it still exists.
	if req.DeletionMode != "explicit" {
		expiry, err := time.Parse(time.RFC3339Nano, req.PreservationExpiresAt)
		if req.DeletionMode != "automatic" || err != nil || !expiry.After(time.Now()) {
			reply(w, http.StatusConflict, map[string]string{"error": "automatic deletion preservation expired"})
			return
		}
	}
	if err := s.slots.markDeleting(workspaceID, req.WorkspaceGeneration, req.DeletionMode == "automatic"); err != nil {
		slog.Warn("machine: deletion refused", "workspaceId", workspaceID, "generation", req.WorkspaceGeneration, "error", err)
		status := http.StatusServiceUnavailable
		if errors.Is(err, errSuperseded) {
			status = http.StatusConflict
		}
		reply(w, status, map[string]string{"error": err.Error()})
		return
	}
	s.slots.cancelStart(workspaceID)
	unlock := s.slots.lock(workspaceID)
	err := s.slots.remove(context.WithoutCancel(r.Context()), workspaceID)
	unlock()
	if err != nil {
		slog.Error("machine: workspace not deleted yet", "workspaceId", workspaceID, "error", err)
		reply(w, http.StatusServiceUnavailable, map[string]string{"error": "physical cleanup pending: " + err.Error()})
		return
	}
	slog.Info("machine: workspace deleted", "workspaceId", workspaceID, "filesKept", s.slots.sleeping(workspaceID) != nil)
	reply(w, http.StatusOK, struct {
		deletionIdentity
		PhysicalDeleted bool `json:"physicalDeleted"`
		Success         bool `json:"success"`
	}{req.deletionIdentity, true, true})
}

func (s *server) listWorkspaces(w http.ResponseWriter, _ *http.Request) {
	out := []map[string]string{}
	for _, slot := range s.slots.list() {
		at := slot.CreatedAt.Format(time.RFC3339)
		out = append(out, map[string]string{"id": slot.WorkspaceID, "repository": slot.Repository,
			"branch": slot.Branch, "status": "running", "createdAt": at, "updatedAt": at})
	}
	reply(w, http.StatusOK, map[string]any{"workspaces": out})
}

// systemInfo leaves out the containers the owner runs for themselves.
func (s *server) systemInfo(w http.ResponseWriter, _ *http.Request) {
	info, err := collector.Collect()
	if err != nil {
		reply(w, http.StatusServiceUnavailable, map[string]string{"error": err.Error()})
		return
	}
	info.Docker = sysinfo.DockerInfo{Version: info.Docker.Version, ContainerList: []sysinfo.ContainerInfo{}}
	reply(w, http.StatusOK, info)
}

func retry(ctx context.Context, attempts int, try func() error) error {
	delay := time.Second
	for {
		err := try()
		attempts--
		if err == nil || attempts == 0 {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(delay):
		}
		delay *= 2
	}
}
