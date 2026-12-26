package machine

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	brokerPort    = 18099
	firstSlotPort = 18100
	// Starting the agent process itself takes well under a second; the rest is a busy machine.
	slotStartTimeout = 60 * time.Second
	slotPollInterval = 100 * time.Millisecond
)

var errMachineFull = errors.New("this machine already runs as many workspaces as its owner allows")

// Slot is one workspace on this machine.
type Slot struct {
	WorkspaceID string    `json:"workspaceId"`
	ProjectID   string    `json:"projectId"`
	Repository  string    `json:"repository"`
	Branch      string    `json:"branch"`
	Index       int       `json:"index"`
	Secret      string    `json:"secret"`
	CreatedAt   time.Time `json:"createdAt"`
	// Deleting is set before anything is removed, so a crash cannot bring a deleted slot back.
	Deleting bool `json:"deleting,omitempty"`
	// Stopped means SAM put the workspace to sleep. Its files stay until SAM deletes it, but it no
	// longer counts as running: SAM has given its place to other work.
	Stopped bool `json:"stopped,omitempty"`
}

func (s *Slot) port() int       { return firstSlotPort + 2*s.Index }
func (s *Slot) tunnelPort() int { return s.port() + 1 }

// createRequest is the part of SAM's create call the supervisor needs. The whole call goes to the
// slot's agent unchanged.
type createRequest struct {
	WorkspaceID   string `json:"workspaceId"`
	ProjectID     string `json:"projectId"`
	Repository    string `json:"repository"`
	Branch        string `json:"branch"`
	CallbackToken string `json:"callbackToken"`
}

type slotManager struct {
	layout   Layout
	id       *Identity
	launcher launcher

	mu    sync.Mutex
	slots map[string]*Slot
	// busy serializes work on one workspace without holding mu across process starts.
	busy map[string]*sync.Mutex
}

func newSlotManager(layout Layout, id *Identity, l launcher) *slotManager {
	return &slotManager{layout: layout, id: id, launcher: l, slots: map[string]*Slot{}, busy: map[string]*sync.Mutex{}}
}

// get and list return copies: the stored slot changes under mu.
func (m *slotManager) get(workspaceID string) *Slot {
	m.mu.Lock()
	defer m.mu.Unlock()
	slot := m.slots[workspaceID]
	if slot == nil {
		return nil
	}
	found := *slot
	return &found
}

func (m *slotManager) list() []*Slot {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]*Slot, 0, len(m.slots))
	for _, slot := range m.slots {
		found := *slot
		out = append(out, &found)
	}
	return out
}

func (m *slotManager) lock(workspaceID string) func() {
	m.mu.Lock()
	l := m.busy[workspaceID]
	if l == nil {
		l = &sync.Mutex{}
		m.busy[workspaceID] = l
	}
	m.mu.Unlock()
	l.Lock()
	return l.Unlock
}

// allocate reserves a slot, or returns the one this workspace already has.
func (m *slotManager) allocate(req createRequest) (slot *Slot, created bool, err error) {
	if err := validWorkspaceID(req.WorkspaceID); err != nil {
		return nil, false, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if existing := m.slots[req.WorkspaceID]; existing != nil {
		found := *existing
		return &found, false, nil
	}
	used, running := map[int]bool{}, 0
	for _, slot := range m.slots {
		used[slot.Index] = true
		if !slot.Stopped {
			running++
		}
	}
	if running >= m.id.Slots.Max {
		return nil, false, errMachineFull
	}
	index := 0
	for used[index] {
		index++
	}
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return nil, false, err
	}
	slot = &Slot{WorkspaceID: req.WorkspaceID, ProjectID: req.ProjectID, Repository: req.Repository,
		Branch: req.Branch, Index: index, Secret: hex.EncodeToString(secret), CreatedAt: time.Now().UTC()}
	if err := writeJSONFile(m.layout.SlotFile(slot.WorkspaceID), slot); err != nil {
		return nil, false, err
	}
	stored := *slot
	m.slots[slot.WorkspaceID] = &stored
	return slot, true, nil
}

// setStopped records that SAM stopped or restarted the workspace.
func (m *slotManager) setStopped(workspaceID string, stopped bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	slot := m.slots[workspaceID]
	if slot == nil || slot.Stopped == stopped {
		return nil
	}
	slot.Stopped = stopped
	return writeJSONFile(m.layout.SlotFile(workspaceID), slot)
}

// environment is everything a slot's agent is told. The node token is not in it: CALLBACK_TOKEN is
// the slot's own secret, which only the broker accepts.
func (m *slotManager) environment(slot *Slot) []string {
	dir := m.layout.SlotDir(slot.WorkspaceID)
	home, work, state := filepath.Join(dir, "home"), filepath.Join(dir, "work"), filepath.Join(dir, "state")
	path := strings.Join([]string{
		filepath.Join(home, ".npm-global", "bin"), filepath.Join(home, ".local", "bin"), filepath.Join(dir, "bin"),
		filepath.Join(m.layout.Agents(), "bin"), filepath.Join(m.layout.Node(), "bin"),
		"/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"}, ":")
	return []string{
		"NODE_ROLE=standalone",
		"NODE_ID=" + m.id.NodeID,
		"NODE_USER_ID=" + m.id.UserID,
		"NODE_RUNTIME_INCARNATION_ID=" + m.id.RuntimeIncarnationID,
		"WORKSPACE_ID=" + slot.WorkspaceID,
		"PROJECT_ID=" + slot.ProjectID,
		"REPOSITORY=" + slot.Repository,
		"BRANCH=" + slot.Branch,
		"CONTROL_PLANE_URL=" + m.id.ControlPlaneURL,
		"NODE_CONTROL_PLANE_URL=http://127.0.0.1:" + strconv.Itoa(brokerPort) + "/slots/" + slot.WorkspaceID,
		"CALLBACK_TOKEN=" + slot.Secret,
		"CONTAINER_MODE=false",
		"PORT_SCAN_ENABLED=false",
		"VM_AGENT_HOST=127.0.0.1",
		"VM_AGENT_PROTOCOL=http",
		"VM_AGENT_PORT=" + strconv.Itoa(slot.port()),
		"VM_AGENT_TUNNEL_ENABLED=true",
		"VM_AGENT_TUNNEL_PORT=" + strconv.Itoa(slot.tunnelPort()),
		"WORKSPACE_DIR=" + work,
		"CONTAINER_WORK_DIR=" + work,
		"GIT_CREDENTIAL_HELPER_PATH=" + filepath.Join(dir, "bin", "git-credential-sam"),
		// Outside HOME: snapshots capture HOME, and this is the machine's state, not the user's.
		"PERSISTENCE_DB_PATH=" + filepath.Join(state, "state.db"),
		"EVENTSTORE_DB_PATH=" + filepath.Join(state, "events.db"),
		"METRICS_DB_PATH=" + filepath.Join(state, "metrics.db"),
		"BOOTSTRAP_STATE_PATH=" + filepath.Join(state, "bootstrap-state.json"),
		"RESOURCE_HISTORY_SPOOL_DIR=" + filepath.Join(state, "resource-history"),
		"RESUME_SESSIONS_ON_START=true",
		"HOME=" + home,
		// Tools such as XcodeGen refuse to run without a user name.
		"USER=" + slotUser(slot.Index),
		"LOGNAME=" + slotUser(slot.Index),
		"NPM_CONFIG_PREFIX=" + filepath.Join(home, ".npm-global"),
		"SAM_AGENT_HOME=" + filepath.Join(home, ".local"),
		// xcrun keeps its lookup cache here. Without a TMPDIR of its own a hidden Mac user has none,
		// and every git, xcodebuild and simctl call spends about 20 seconds searching again.
		"TMPDIR=" + filepath.Join(dir, "tmp"),
		"SHELL=/bin/bash",
		"LANG=C.UTF-8",
		"PATH=" + path,
	}
}

// start launches the slot's agent and waits until it answers. It is also how a slot comes back
// after a reboot: the repository and the agent's own state are still in its directory.
func (m *slotManager) start(ctx context.Context, slot *Slot) error {
	dir := m.layout.SlotDir(slot.WorkspaceID)
	for _, sub := range []string{"", "home", "work", "state", "bin", "tmp"} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o700); err != nil {
			return err
		}
	}
	env := m.environment(slot)
	for _, entry := range env {
		if strings.ContainsAny(entry, "\r\n") {
			return errors.New("a workspace setting contains a line break")
		}
	}
	if err := writePrivate(m.layout.SlotEnv(slot.WorkspaceID), []byte(strings.Join(env, "\n")+"\n")); err != nil {
		return err
	}
	spec := launchSpec{WorkspaceID: slot.WorkspaceID, Index: slot.Index, Binary: m.layout.Binary(),
		EnvFile: m.layout.SlotEnv(slot.WorkspaceID), Env: env, Dir: dir, MemoryMaxMB: m.id.Slots.MemoryMaxMB}
	if err := m.launcher.Prepare(ctx, spec); err != nil {
		return err
	}
	if err := m.launcher.Start(ctx, spec); err != nil {
		return err
	}
	deadline := time.Now().Add(slotStartTimeout)
	for !m.healthy(ctx, slot) {
		if time.Now().After(deadline) {
			return fmt.Errorf("the workspace agent did not answer within %s", slotStartTimeout)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(slotPollInterval):
		}
	}
	return nil
}

func (m *slotManager) healthy(ctx context.Context, slot *Slot) bool {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/health", slot.tunnelPort()), nil)
	if err != nil {
		return false
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

// remove ends the slot's processes and deletes its files, then proves both. It is safe to repeat.
func (m *slotManager) remove(ctx context.Context, slot *Slot) error {
	m.mu.Lock()
	stored := m.slots[slot.WorkspaceID]
	if stored == nil { // another request finished first
		m.mu.Unlock()
		return nil
	}
	stored.Deleting = true
	err := writeJSONFile(m.layout.SlotFile(slot.WorkspaceID), stored)
	m.mu.Unlock()
	if err != nil {
		return err
	}
	if err := m.launcher.Stop(ctx, slot.WorkspaceID, slot.Index); err != nil {
		return err
	}
	dir := m.layout.SlotDir(slot.WorkspaceID)
	if err := removeTree(dir); err != nil {
		return err
	}
	if _, err := os.Lstat(dir); !errors.Is(err, os.ErrNotExist) {
		return errors.New("the workspace directory is still there")
	}
	_ = os.Remove(m.layout.SlotEnv(slot.WorkspaceID))
	if err := os.Remove(m.layout.SlotFile(slot.WorkspaceID)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	m.mu.Lock()
	delete(m.slots, slot.WorkspaceID)
	m.mu.Unlock()
	return nil
}

// removeTree deletes a directory even when it holds read-only directories, as Go's module cache does.
func removeTree(dir string) error {
	if err := os.RemoveAll(dir); err == nil {
		return nil
	}
	_ = filepath.WalkDir(dir, func(path string, entry os.DirEntry, err error) error {
		if err == nil && entry.IsDir() {
			_ = os.Chmod(path, 0o700)
		}
		return nil
	})
	return os.RemoveAll(dir)
}

// adopt picks up the slots of the previous supervisor. Slots outlive it, so after an update they
// are still running; after a reboot they are started again.
func (m *slotManager) adopt(ctx context.Context) error {
	files, err := filepath.Glob(filepath.Join(m.layout.State(), "slots", "*.json"))
	if err != nil {
		return err
	}
	for _, file := range files {
		slot := &Slot{}
		if err := readJSON(file, slot); err != nil || validWorkspaceID(slot.WorkspaceID) != nil {
			slog.Error("machine: unreadable slot record", "file", filepath.Base(file), "error", err)
			continue
		}
		m.slots[slot.WorkspaceID] = slot
	}
	for _, slot := range m.list() {
		go func() {
			defer m.lock(slot.WorkspaceID)()
			var err error
			switch {
			case slot.Deleting:
				err = m.remove(ctx, slot)
			case !m.healthy(ctx, slot):
				err = m.start(ctx, slot)
			}
			slog.Info("machine: slot adopted", "workspaceId", slot.WorkspaceID, "error", err)
		}()
	}
	return nil
}
