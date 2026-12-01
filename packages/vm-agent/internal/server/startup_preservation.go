package server

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

// Standalone has one workspace. The gate survives capture failures and is
// retained until this process exits; final capture retries remain admitted.
type startupPreservationState struct {
	mu                                     sync.Mutex
	held                                   bool
	workspaceID, sessionID, id, generation string
	next                                   uint64
	active                                 map[uint64]*startupPreservationRequest
	ptyDrained                             chan struct{}
	drained                                chan struct{}
}
type startupPreservationRequest struct {
	cancel context.CancelFunc
	conn   net.Conn
}

func startupPreservationManagementRequest(r *http.Request) bool {
	switch r.Pattern {
	case "GET /health", "GET /git-credential", "PUT /session-snapshot-upload-relay",
		"POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/hibernate",
		"POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/preservation-fence/verify":
		return true
	default:
		return false
	}
}
func (s *Server) startupPreservationHandler(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.config == nil || !s.config.IsStandaloneMode() || startupPreservationManagementRequest(r) {
			next(w, r)
			return
		}
		gate := &s.startupPreservation
		gate.mu.Lock()
		if gate.held {
			gate.mu.Unlock()
			writeError(w, http.StatusConflict, "workspace is preserving its final startup checkpoint")
			return
		}
		if gate.active == nil {
			gate.active = make(map[uint64]*startupPreservationRequest)
		}
		gate.next++
		id := gate.next
		ctx, cancel := context.WithCancel(r.Context())
		entry := &startupPreservationRequest{cancel: cancel}
		gate.active[id] = entry
		gate.mu.Unlock()
		defer func() {
			cancel()
			gate.mu.Lock()
			delete(gate.active, id)
			if gate.held && len(gate.active) == 0 && gate.drained != nil {
				close(gate.drained)
				gate.drained = nil
			}
			gate.mu.Unlock()
		}()
		next(&startupPreservationWriter{ResponseWriter: w, gate: gate, entry: entry}, r.WithContext(ctx))
	}
}

type startupPreservationWriter struct {
	http.ResponseWriter
	gate  *startupPreservationState
	entry *startupPreservationRequest
}

func (w *startupPreservationWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }
func (w *startupPreservationWriter) Flush()                      { _ = http.NewResponseController(w.ResponseWriter).Flush() }
func (w *startupPreservationWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err != nil {
		return nil, nil, err
	}
	w.gate.mu.Lock()
	defer w.gate.mu.Unlock()
	if w.gate.held {
		_ = conn.Close()
		return nil, nil, errors.New("workspace preservation fenced connection")
	}
	w.entry.conn = conn
	return conn, rw, nil
}

func (s *Server) quiesceStartupPreservation(ctx context.Context, input *sessionSnapshotHandlerInput) error {
	if s.config == nil || !s.config.IsStandaloneMode() || input.runtimeName != "cf-container" {
		return errors.New("startup preservation requires a standalone Cloudflare runtime")
	}
	ctx, cancel := context.WithTimeout(ctx, s.sessionSnapshotOperationTimeout())
	defer cancel()
	if err := s.holdAndDrainStartupRequests(ctx, input); err != nil {
		return err
	}
	if err := s.requireStartupPreservationJobsIdle(input.workspaceID); err != nil {
		return err
	}
	if err := s.fenceStartupSessionHost(input); err != nil {
		return err
	}
	if err := s.drainStartupPTY(ctx, input.runtime); err != nil {
		return err
	}
	check := s.startupPreservationProcessCheck
	if check == nil {
		check = verifyStandalonePreservationProcesses
	}
	return check(ctx)
}

func (s *Server) fenceStartupSessionHost(input *sessionSnapshotHandlerInput) error {
	s.sessionHostMu.Lock()
	defer s.sessionHostMu.Unlock()
	if s.workspaceRestorePendingLocked(input.workspaceID) || s.workspaceCreationPendingLocked(input.workspaceID) {
		return errors.New("workspace lifecycle work is still active")
	}
	for key, host := range s.sessionHosts {
		if !strings.HasPrefix(key, input.workspaceID+":") {
			continue
		}
		if key != input.workspaceID+":"+input.sessionID {
			return errors.New("another agent host is retained; startup preservation cannot quiesce")
		}
		if err := host.FenceFailedStartupForPreservation(); err != nil {
			return err
		}
	}
	return nil
}

// A timed-out close remains owned by this fence. A retry must wait for the
// same close loop, so no delayed signal can race a later capture's helpers.
func (s *Server) drainStartupPTY(ctx context.Context, runtime *WorkspaceRuntime) error {
	gate := &s.startupPreservation
	gate.mu.Lock()
	if gate.ptyDrained == nil {
		gate.ptyDrained = make(chan struct{})
		done := gate.ptyDrained
		go func() {
			if runtime.PTY != nil {
				runtime.PTY.CloseAllSessions()
			}
			close(done)
		}()
	}
	done := gate.ptyDrained
	gate.mu.Unlock()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("drain startup terminals: %w", ctx.Err())
	}
}

// The common route fence drains sync writes and existing WebSockets. Known
// async jobs refuse capture; host startup is fenced at its common restart path.
// Standalone heartbeat deployment work is disabled by RoleStandalone; remaining
// callback/report/token loops write only network/state.db, outside repo/HOME.
// Capture holds the ordinary chat/workspace locks. Unknown child/orphan writers
// then fail the PID-1 inventory proof rather than being killed or discarded.
func (s *Server) holdAndDrainStartupRequests(ctx context.Context, input *sessionSnapshotHandlerInput) error {
	gate := &s.startupPreservation
	gate.mu.Lock()
	if gate.held && (gate.workspaceID != input.workspaceID || gate.sessionID != input.sessionID) {
		gate.mu.Unlock()
		return errors.New("another startup preservation owns this runtime")
	}
	if !gate.held {
		gate.held = true
		gate.workspaceID = input.workspaceID
		gate.sessionID = input.sessionID
		gate.id = randomEventID()
	}
	var pending <-chan struct{}
	if len(gate.active) > 0 {
		if gate.drained == nil {
			gate.drained = make(chan struct{})
		}
		pending = gate.drained
	}
	var connections []net.Conn
	for _, entry := range gate.active {
		entry.cancel()
		if entry.conn != nil {
			connections = append(connections, entry.conn)
		}
	}
	gate.mu.Unlock()
	for _, conn := range connections {
		_ = conn.Close()
	}
	if pending != nil {
		select {
		case <-pending:
		case <-ctx.Done():
			return fmt.Errorf("drain startup workspace requests: %w", ctx.Err())
		}
	}
	return nil
}

func (s *Server) requireStartupPreservationJobsIdle(workspaceID string) error {
	s.inFlightJobsMu.Lock()
	active := len(s.inFlightJobs) > 0
	s.inFlightJobsMu.Unlock()
	if active {
		return errors.New("detached deployment work is still active")
	}
	s.publishJobsMu.Lock()
	defer s.publishJobsMu.Unlock()
	for _, job := range s.publishJobs {
		if job.WorkspaceID == workspaceID && job.CompletedAt.IsZero() {
			return errors.New("detached publish work is still active")
		}
	}
	s.secretExecMu.Lock()
	defer s.secretExecMu.Unlock()
	for _, job := range s.secretExecJobs {
		if job.WorkspaceID == workspaceID {
			select {
			case <-job.Done:
			default:
				return errors.New("secret execution work is still active")
			}
		}
	}
	return nil
}
func verifyStandalonePreservationProcesses(ctx context.Context) error {
	// The baked bootstrap execs vm-agent as PID 1; adopted detached children
	// remain visible here even after their terminal process group exits.
	if os.Getpid() != 1 {
		return errors.New("startup preservation requires the isolated PID 1 runtime")
	}
	return verifyPreservationProcessInventory(ctx, "/proc", os.Getpid())
}
func verifyPreservationProcessInventory(ctx context.Context, root string, self int) error {
	dir, err := os.Open(root)
	if err != nil {
		return err
	}
	defer dir.Close()
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		entries, readErr := dir.ReadDir(1)
		for _, entry := range entries {
			if err := verifyPreservationProcessEntry(root, entry.Name(), self); err != nil {
				return err
			}
		}
		if errors.Is(readErr, io.EOF) {
			return nil
		}
		if readErr != nil {
			return readErr
		}
	}
}

func verifyPreservationProcessEntry(root, name string, self int) error {
	pid, err := strconv.Atoi(name)
	if err != nil || pid == self {
		return nil
	}
	data, err := os.ReadFile(filepath.Join(root, name, "stat"))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	end := strings.LastIndexByte(string(data), ')')
	if end < 0 || len(data) <= end+2 {
		return errors.New("cannot establish workspace process state")
	}
	state := data[end+2]
	if state != 'Z' && state != 'X' {
		return fmt.Errorf("workspace process %d remains outside the drained runtime", pid)
	}
	return nil
}
func (s *Server) bindStartupPreservationCapture(workspaceID, sessionID, generation string) string {
	gate := &s.startupPreservation
	gate.mu.Lock()
	defer gate.mu.Unlock()
	if !gate.held || len(gate.active) != 0 || gate.workspaceID != workspaceID || gate.sessionID != sessionID {
		return ""
	}
	gate.generation = generation
	return gate.id
}
func (s *Server) handleVerifyStartupPreservationFence(w http.ResponseWriter, r *http.Request) {
	workspaceID, sessionID := r.PathValue("workspaceId"), r.PathValue("sessionId")
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}
	var body struct {
		MutationFenceID    string `json:"mutationFenceId"`
		SnapshotGeneration string `json:"snapshotGeneration"`
	}
	if json.NewDecoder(r.Body).Decode(&body) != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	gate := &s.startupPreservation
	gate.mu.Lock()
	valid := gate.held && gate.id != "" && body.MutationFenceID == gate.id && body.SnapshotGeneration != "" && body.SnapshotGeneration == gate.generation && workspaceID == gate.workspaceID && sessionID == gate.sessionID && len(gate.active) == 0
	gate.mu.Unlock()
	if !valid {
		writeError(w, http.StatusConflict, "startup preservation fence is unavailable")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"held": true})
}
