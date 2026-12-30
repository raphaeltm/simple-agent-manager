package agentsessions

import (
	"fmt"
	"sort"
	"sync"
	"time"
)

type Status string

const (
	StatusRunning   Status = "running"
	StatusSuspended Status = "suspended"
	StatusStopped   Status = "stopped"
	StatusError     Status = "error"
)

// creationIdentity is immutable request provenance, separate from mutable display state.
type creationIdentity struct {
	Label, ProjectID, ChatSessionID string
}

type Session struct {
	creationIdentity *creationIdentity
	ID               string     `json:"id"`
	WorkspaceID      string     `json:"workspaceId"`
	Status           Status     `json:"status"`
	Label            string     `json:"label,omitempty"`
	AgentType        string     `json:"agentType,omitempty"`
	AcpSessionID     string     `json:"acpSessionId,omitempty"`
	LastPrompt       string     `json:"lastPrompt,omitempty"`
	CreatedAt        time.Time  `json:"createdAt"`
	UpdatedAt        time.Time  `json:"updatedAt"`
	StoppedAt        *time.Time `json:"stoppedAt,omitempty"`
	SuspendedAt      *time.Time `json:"suspendedAt,omitempty"`
	Error            string     `json:"errorMessage,omitempty"`
}

type Manager struct {
	mu                sync.RWMutex
	workspaceSessions map[string]map[string]Session
	idempotency       map[string]string
}

func NewManager() *Manager {
	return &Manager{
		workspaceSessions: make(map[string]map[string]Session),
		idempotency:       make(map[string]string),
	}
}

func (m *Manager) Create(workspaceID, sessionID, label, idempotencyKey string) (Session, bool, error) {
	return m.create(workspaceID, sessionID, label, idempotencyKey, nil, false, false)
}

// CreateRouted converges same-process retries with matching original routing.
// Legacy/reloaded sessions without that provenance fail closed.
func (m *Manager) CreateRouted(workspaceID, sessionID, label, idempotencyKey, projectID, chatSessionID string) (Session, bool, error) {
	return m.create(workspaceID, sessionID, label, idempotencyKey, &creationIdentity{label, projectID, chatSessionID}, false, false)
}

// CreateRoutedOnEmptyWorkspace atomically admits a fresh standalone restore,
// excluding concurrent normal session creation and other restore claims.
func (m *Manager) CreateRoutedOnEmptyWorkspace(workspaceID, sessionID, projectID, chatSessionID string) (Session, bool, error) {
	identity := &creationIdentity{"Restored session", projectID, chatSessionID}
	return m.create(workspaceID, sessionID, identity.Label, "", identity, true, false)
}

// ValidateRoutedCreation checks retry identity without publishing a new session.
// A caller that will perform a message handoff must validate before side effects.
func (m *Manager) ValidateRoutedCreation(workspaceID, sessionID, label, key, projectID, chatSessionID string) (Session, bool, error) {
	return m.create(workspaceID, sessionID, label, key, &creationIdentity{label, projectID, chatSessionID}, false, true)
}

func (m *Manager) create(workspaceID, sessionID, label, idempotencyKey string, identity *creationIdentity, requireEmpty, validateOnly bool) (Session, bool, error) {
	if workspaceID == "" {
		return Session{}, false, fmt.Errorf("workspace ID is required")
	}
	if sessionID == "" {
		return Session{}, false, fmt.Errorf("session ID is required")
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	if idempotencyKey != "" {
		if existingID, ok := m.idempotency[m.idempotencyKey(workspaceID, idempotencyKey)]; ok {
			if ws, ok := m.workspaceSessions[workspaceID]; ok {
				if session, ok := ws[existingID]; ok {
					if identity != nil && (session.ID != sessionID || !session.matchesCreation(identity)) {
						return Session{}, false, fmt.Errorf("session creation identity or state conflicts")
					}
					return session, true, nil
				}
			}
		}
	}

	if existing, exists := m.workspaceSessions[workspaceID][sessionID]; exists {
		if identity != nil && existing.matchesCreation(identity) {
			return existing, true, nil
		}
		return Session{}, false, fmt.Errorf("session already exists: %s", sessionID)
	}

	if requireEmpty && len(m.workspaceSessions[workspaceID]) != 0 {
		return Session{}, false, fmt.Errorf("standalone restore requires an empty workspace session registry")
	}
	if validateOnly {
		return Session{}, false, nil
	}
	if m.workspaceSessions[workspaceID] == nil {
		m.workspaceSessions[workspaceID] = make(map[string]Session)
	}
	now := time.Now().UTC()
	session := Session{
		creationIdentity: identity,
		ID:               sessionID,
		WorkspaceID:      workspaceID,
		Status:           StatusRunning,
		Label:            label,
		CreatedAt:        now,
		UpdatedAt:        now,
	}
	m.workspaceSessions[workspaceID][sessionID] = session
	if idempotencyKey != "" {
		m.idempotency[m.idempotencyKey(workspaceID, idempotencyKey)] = sessionID
	}
	return session, false, nil
}

func (m *Manager) Stop(workspaceID, sessionID string) (Session, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	workspaceMap, ok := m.workspaceSessions[workspaceID]
	if !ok {
		return Session{}, fmt.Errorf("workspace not found: %s", workspaceID)
	}

	session, ok := workspaceMap[sessionID]
	if !ok {
		return Session{}, fmt.Errorf("session not found: %s", sessionID)
	}

	if session.Status == StatusStopped {
		return session, nil
	}

	now := time.Now().UTC()
	session.Status = StatusStopped
	session.UpdatedAt = now
	session.StoppedAt = &now
	workspaceMap[sessionID] = session
	return session, nil
}

// Suspend transitions a session to suspended status. The AcpSessionID is
// preserved so the session can later be resumed via LoadSession.
func (m *Manager) Suspend(workspaceID, sessionID string) (Session, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	workspaceMap, ok := m.workspaceSessions[workspaceID]
	if !ok {
		return Session{}, fmt.Errorf("workspace not found: %s", workspaceID)
	}

	session, ok := workspaceMap[sessionID]
	if !ok {
		return Session{}, fmt.Errorf("session not found: %s", sessionID)
	}

	if session.Status != StatusRunning && session.Status != StatusError {
		return Session{}, fmt.Errorf("session cannot be suspended from status %s", session.Status)
	}

	now := time.Now().UTC()
	session.Status = StatusSuspended
	session.SuspendedAt = &now
	session.UpdatedAt = now
	session.Error = ""
	workspaceMap[sessionID] = session
	return session, nil
}

// Resume transitions a session from suspended back to running.
func (m *Manager) Resume(workspaceID, sessionID string) (Session, error) {
	return m.resume(workspaceID, sessionID, false)
}

// ResumeStopped is the explicit management resume. Viewer attach retains the
// suspended-only Resume contract and cannot restart an intentionally stopped agent.
func (m *Manager) ResumeStopped(workspaceID, sessionID string) (Session, error) {
	return m.resume(workspaceID, sessionID, true)
}

func (m *Manager) resume(workspaceID, sessionID string, explicit bool) (Session, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	workspaceMap, ok := m.workspaceSessions[workspaceID]
	if !ok {
		return Session{}, fmt.Errorf("workspace not found: %s", workspaceID)
	}

	session, ok := workspaceMap[sessionID]
	if !ok {
		return Session{}, fmt.Errorf("session not found: %s", sessionID)
	}

	if explicit && session.Status == StatusRunning {
		return session, nil
	}
	if session.Status != StatusSuspended && !(explicit && session.Status == StatusStopped) {
		return Session{}, fmt.Errorf("session cannot be resumed from status %s", session.Status)
	}

	now := time.Now().UTC()
	session.Status = StatusRunning
	session.SuspendedAt = nil
	session.StoppedAt = nil
	session.UpdatedAt = now
	workspaceMap[sessionID] = session
	return session, nil
}

// UpdateLastPrompt stores the last user message for discoverability in session history.
func (m *Manager) UpdateLastPrompt(workspaceID, sessionID, lastPrompt string) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	workspaceMap, ok := m.workspaceSessions[workspaceID]
	if !ok {
		return fmt.Errorf("workspace not found: %s", workspaceID)
	}

	session, ok := workspaceMap[sessionID]
	if !ok {
		return fmt.Errorf("session not found: %s", sessionID)
	}

	session.LastPrompt = lastPrompt
	session.UpdatedAt = time.Now().UTC()
	workspaceMap[sessionID] = session
	return nil
}

func (m *Manager) List(workspaceID string) []Session {
	m.mu.RLock()
	defer m.mu.RUnlock()

	workspaceMap, ok := m.workspaceSessions[workspaceID]
	if !ok {
		return []Session{}
	}

	result := make([]Session, 0, len(workspaceMap))
	for _, session := range workspaceMap {
		result = append(result, session)
	}

	// Sort oldest first so tab ordering matches creation order
	sort.Slice(result, func(i, j int) bool {
		return result[i].CreatedAt.Before(result[j].CreatedAt)
	})

	return result
}

func (m *Manager) Get(workspaceID, sessionID string) (Session, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()

	workspaceMap, ok := m.workspaceSessions[workspaceID]
	if !ok {
		return Session{}, false
	}

	session, ok := workspaceMap[sessionID]
	return session, ok
}

// UpdateAcpSessionID updates the ACP session ID and agent type for a session.
// Called after a successful NewSession or LoadSession to track the ACP session
// for reconnection with LoadSession.
func (m *Manager) UpdateAcpSessionID(workspaceID, sessionID, acpSessionID, agentType string) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	workspaceMap, ok := m.workspaceSessions[workspaceID]
	if !ok {
		return fmt.Errorf("workspace not found: %s", workspaceID)
	}

	session, ok := workspaceMap[sessionID]
	if !ok {
		return fmt.Errorf("session not found: %s", sessionID)
	}

	session.AcpSessionID = acpSessionID
	session.AgentType = agentType
	session.UpdatedAt = time.Now().UTC()
	workspaceMap[sessionID] = session
	return nil
}

// PrepareDegradedRestoreFallback clears failed strict-restore state so the
// existing control-plane routing session can start a fresh ACP session. This is
// intentionally narrower than Resume: snapshot restore may have marked the
// session error after LoadSession failed, but the control plane still needs the
// same session ID to accept the queued wake prompt.
func (m *Manager) PrepareDegradedRestoreFallback(workspaceID, sessionID string) (Session, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	workspaceMap, ok := m.workspaceSessions[workspaceID]
	if !ok {
		return Session{}, fmt.Errorf("workspace not found: %s", workspaceID)
	}

	session, ok := workspaceMap[sessionID]
	if !ok {
		return Session{}, fmt.Errorf("session not found: %s", sessionID)
	}

	session.Status = StatusRunning
	session.AgentType = ""
	session.AcpSessionID = ""
	session.Error = ""
	session.SuspendedAt = nil
	session.StoppedAt = nil
	session.UpdatedAt = time.Now().UTC()
	workspaceMap[sessionID] = session
	return session, nil
}

func (m *Manager) MarkError(workspaceID, sessionID, agentType, message string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	workspaceMap, ok := m.workspaceSessions[workspaceID]
	if !ok {
		return fmt.Errorf("workspace not found: %s", workspaceID)
	}
	session, ok := workspaceMap[sessionID]
	if !ok {
		return fmt.Errorf("session not found: %s", sessionID)
	}
	// Credential/install I/O can finish after explicit Stop/suspend. Its late
	// failure has no authority to replace that intentional inactive state.
	if session.Status == StatusStopped || session.Status == StatusSuspended {
		return nil
	}

	session.Status = StatusError
	session.AgentType = agentType
	session.Error = message
	session.UpdatedAt = time.Now().UTC()
	workspaceMap[sessionID] = session
	return nil
}

// ClearError makes a chat whose agent failed to start one that may be started again.
func (m *Manager) ClearError(workspaceID, sessionID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	session, ok := m.workspaceSessions[workspaceID][sessionID]
	if !ok || session.Status != StatusError {
		return
	}
	session.Status, session.Error, session.UpdatedAt = StatusRunning, "", time.Now().UTC()
	m.workspaceSessions[workspaceID][sessionID] = session
}

func (m *Manager) RemoveWorkspace(workspaceID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.workspaceSessions, workspaceID)
}

func (m *Manager) idempotencyKey(workspaceID, key string) string {
	return workspaceID + ":" + key
}

func (s Session) matchesCreation(identity *creationIdentity) bool {
	return s.Status == StatusRunning && s.creationIdentity != nil && *s.creationIdentity == *identity
}

// MatchesRouting requires same-process provenance; a persisted tab cannot prove
// that snapshot reapplication is safe after restart.
func (s Session) MatchesRouting(projectID, chatSessionID string) bool {
	return s.Status == StatusRunning && s.HasRoutingIdentity(projectID, chatSessionID)
}

// HasRoutingIdentity checks same-process provenance without treating a runtime
// error as identity loss. It never authorizes fresh session/restore admission.
func (s Session) HasRoutingIdentity(projectID, chatSessionID string) bool {
	return s.creationIdentity != nil && s.creationIdentity.ProjectID == projectID && s.creationIdentity.ChatSessionID == chatSessionID
}

// RoutedChatSessionID is the chat session this agent session was created for,
// or "" when it carries no creation identity (a persisted tab after restart).
func (s Session) RoutedChatSessionID() string {
	if s.creationIdentity == nil {
		return ""
	}
	return s.creationIdentity.ChatSessionID
}
