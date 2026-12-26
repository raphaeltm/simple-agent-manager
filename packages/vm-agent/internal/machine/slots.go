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
	// Starting the agent process itself takes well under a second; the rest is a busy machine.
	slotStartTimeout = 60 * time.Second
	slotPollInterval = 100 * time.Millisecond
	// How soon a slot whose container ended is started again, and an unfinished deletion repeated.
	slotCheckInterval = 15 * time.Second
)

// Slot is one workspace on this machine.
type Slot struct {
	WorkspaceID string    `json:"workspaceId"`
	ProjectID   string    `json:"projectId"`
	Repository  string    `json:"repository"`
	Branch      string    `json:"branch"`
	Secret      string    `json:"secret"`
	CreatedAt   time.Time `json:"createdAt"`
	// Deleting is set before anything is removed, so a crash cannot bring a deleted slot back.
	Deleting bool `json:"deleting,omitempty"`
}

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
	// addresses is where each running slot answers. It changes with every start, so it is not stored.
	addresses map[string]string
	// busy serializes work on one workspace without holding mu across process starts.
	busy map[string]*sync.Mutex
}

func newSlotManager(layout Layout, id *Identity, l launcher) *slotManager {
	return &slotManager{layout: layout, id: id, launcher: l, slots: map[string]*Slot{},
		addresses: map[string]string{}, busy: map[string]*sync.Mutex{}}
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

func (m *slotManager) address(workspaceID string) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.addresses[workspaceID]
}

func (m *slotManager) setAddress(workspaceID, address string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.addresses[workspaceID] = address
}

func (m *slotManager) busyLock(workspaceID string) *sync.Mutex {
	m.mu.Lock()
	defer m.mu.Unlock()
	l := m.busy[workspaceID]
	if l == nil {
		l = &sync.Mutex{}
		m.busy[workspaceID] = l
	}
	return l
}

func (m *slotManager) lock(workspaceID string) func() {
	l := m.busyLock(workspaceID)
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
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return nil, false, err
	}
	slot = &Slot{WorkspaceID: req.WorkspaceID, ProjectID: req.ProjectID, Repository: req.Repository,
		Branch: req.Branch, Secret: hex.EncodeToString(secret), CreatedAt: time.Now().UTC()}
	if err := writeJSONFile(m.layout.SlotFile(slot.WorkspaceID), slot); err != nil {
		return nil, false, err
	}
	stored := *slot
	m.slots[slot.WorkspaceID] = &stored
	return slot, true, nil
}

// environment is everything a slot's agent is told. The node token is not in it: CALLBACK_TOKEN is
// the slot's own secret, which only the broker accepts.
func (m *slotManager) environment(slot *Slot) []string {
	dir := m.layout.SlotDir(slot.WorkspaceID)
	home, work, state := filepath.Join(dir, "home"), filepath.Join(dir, "work"), filepath.Join(dir, "state")
	path := strings.Join([]string{
		filepath.Join(home, ".npm-global", "bin"), filepath.Join(home, ".local", "bin"), filepath.Join(dir, "bin"),
		filepath.Join(m.layout.Agents(), "bin"), filepath.Join(m.layout.Node(), "bin"),
		filepath.Join(m.layout.Docker(), "bin"), "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"}, ":")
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
		brokerSocketEnv + "=" + m.layout.BrokerSocket(),
		"NODE_CONTROL_PLANE_URL=http://127.0.0.1:" + strconv.Itoa(slotBrokerPort) + "/slots/" + slot.WorkspaceID,
		"CALLBACK_TOKEN=" + slot.Secret,
		"CONTAINER_MODE=false",
		"PORT_SCAN_ENABLED=false",
		"VM_AGENT_HOST=127.0.0.1",
		"VM_AGENT_PROTOCOL=http",
		"VM_AGENT_PORT=" + strconv.Itoa(slotAgentPort),
		"VM_AGENT_TUNNEL_ENABLED=true",
		"VM_AGENT_TUNNEL_PORT=" + strconv.Itoa(slotTunnelPort),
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
		"DOCKER_HOST=" + innerDockerHost(dir),
		"NPM_CONFIG_PREFIX=" + filepath.Join(home, ".npm-global"),
		"SAM_AGENT_HOME=" + filepath.Join(home, ".local"),
		"SHELL=/bin/bash",
		"LANG=C.UTF-8",
		"PATH=" + path,
	}
}

// start launches the slot's agent and waits until it answers. It is also how a slot comes back
// after a reboot: the repository and the agent's own state are still in its directory. The caller
// holds the slot's lock.
func (m *slotManager) start(ctx context.Context, slot *Slot) error {
	dir := m.layout.SlotDir(slot.WorkspaceID)
	for _, sub := range []string{"", "home", "work", "state", "bin", "run"} {
		path := filepath.Join(dir, sub)
		if err := os.MkdirAll(path, 0o700); err != nil {
			return err
		}
		if os.Geteuid() == 0 {
			// Not the link's target: the slot may have put a link here.
			if err := os.Lchown(path, slotUserID, slotUserID); err != nil {
				return err
			}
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
	spec := launchSpec{WorkspaceID: slot.WorkspaceID, Binary: m.layout.Binary(),
		EnvFile: m.layout.SlotEnv(slot.WorkspaceID), Env: env, Dir: dir}
	address, err := m.launcher.Start(ctx, spec)
	if err != nil {
		return err
	}
	m.setAddress(slot.WorkspaceID, address)
	deadline := time.Now().Add(slotStartTimeout)
	for !healthy(ctx, address) {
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

func healthy(ctx context.Context, address string) bool {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+address+"/health", nil)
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
	if err := m.launcher.Remove(ctx, slot.WorkspaceID); err != nil {
		return err
	}
	dir := m.layout.SlotDir(slot.WorkspaceID)
	if err := os.RemoveAll(dir); err != nil {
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
	delete(m.addresses, slot.WorkspaceID)
	m.mu.Unlock()
	return nil
}

// adopt reads the slots of the previous supervisor.
func (m *slotManager) adopt() error {
	files, err := filepath.Glob(filepath.Join(m.layout.State(), "slots", "*.json"))
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, file := range files {
		slot := &Slot{}
		if err := readJSON(file, slot); err != nil || validWorkspaceID(slot.WorkspaceID) != nil {
			slog.Error("machine: unreadable slot record", "file", filepath.Base(file), "error", err)
			continue
		}
		m.slots[slot.WorkspaceID] = slot
	}
	return nil
}

// keep holds the machine to its slot records until ctx ends.
func (m *slotManager) keep(ctx context.Context) {
	for ctx.Err() == nil {
		m.settle(ctx)
		select {
		case <-ctx.Done():
		case <-time.After(slotCheckInterval):
		}
	}
}

// settle makes every slot what its record says: running, or gone. Slots outlive the supervisor, so
// after an update it finds them running; after a reboot it starts them.
func (m *slotManager) settle(ctx context.Context) {
	var all sync.WaitGroup
	for _, slot := range m.list() {
		all.Go(func() {
			busy := m.busyLock(slot.WorkspaceID)
			if !busy.TryLock() {
				return // being created or deleted right now
			}
			defer busy.Unlock()
			if err := m.settleSlot(ctx, slot.WorkspaceID); err != nil && ctx.Err() == nil {
				slog.Error("machine: slot not as it should be", "workspaceId", slot.WorkspaceID, "error", err)
			}
		})
	}
	all.Wait()
}

func (m *slotManager) settleSlot(ctx context.Context, workspaceID string) error {
	slot := m.get(workspaceID)
	if slot == nil {
		return nil
	}
	if slot.Deleting {
		return m.remove(ctx, slot)
	}
	address, err := m.launcher.Address(ctx, workspaceID)
	if err != nil {
		return err
	}
	if address != "" {
		m.setAddress(workspaceID, address)
		return nil
	}
	slog.Info("machine: starting a slot that is not running", "workspaceId", workspaceID)
	return m.start(ctx, slot)
}
