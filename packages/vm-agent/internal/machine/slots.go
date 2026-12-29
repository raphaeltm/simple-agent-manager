package machine

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

const (
	// Starting the agent process itself takes well under a second; the rest is a busy machine.
	slotStartTimeout = 60 * time.Second
	slotPollInterval = 100 * time.Millisecond
	// How soon a slot whose container ended is started again, and an unfinished deletion repeated.
	slotCheckInterval = 15 * time.Second
	// How long workspaces wait after a start for SAM's first answer. Without a network they start then.
	firstAnswerTimeout = time.Minute
)

// Slot is one workspace on this machine.
type Slot struct {
	WorkspaceID string    `json:"workspaceId"`
	ProjectID   string    `json:"projectId"`
	Repository  string    `json:"repository"`
	Branch      string    `json:"branch"`
	Secret      string    `json:"secret"`
	CreatedAt   time.Time `json:"createdAt"`
	// CallbackToken is the workspace's own credential, for reporting that it could not start.
	CallbackToken string `json:"callbackToken"`
	// HandedOver is set once the slot's agent has SAM's create call and reports for itself.
	HandedOver bool `json:"handedOver,omitempty"`
	// Failure is why the workspace never started. SAM is told, and then the slot is removed.
	Failure string `json:"failure,omitempty"`
	// Deleting is set before anything is removed, so a crash cannot bring a deleted slot back.
	Deleting bool `json:"deleting,omitempty"`
	// KeepFiles is set with Deleting when SAM only puts the chat to sleep.
	KeepFiles bool `json:"keepFiles,omitempty"`
	// KeptAt is set once the workspace is gone and only its files are left, for the chat to go on with.
	KeptAt time.Time `json:"keptAt,omitzero"`
	// KeptBytes is how much disk those take, once that was counted.
	KeptBytes int64 `json:"keptBytes,omitempty"`
	// Continues is the workspace whose kept files this one took over. If SAM deletes this one, it did
	// not become the chat's workspace, and the files go back.
	Continues string `json:"continues,omitempty"`
	// HasFiles is set when it did: its agent then needs no download.
	HasFiles bool `json:"hasFiles,omitempty"`
	// Generation is the newest run of the workspace SAM restarted. A deletion meant for an older one
	// must not take this one's files.
	Generation string `json:"generation,omitempty"`
	// SecretShielded says the slot secret has been kept from the chat's processes since the slot was
	// created: allocate sets it when the launcher shields the secret (launcher.ShieldsSecret), and a
	// start by this agent without that protection clears it for good. An agent from before this field
	// does not clear it (tasks/backlog/2026-12-27-own-machine-shield-record-across-downgrade.md). It is never set later, because the secret
	// lives as long as the slot and an earlier agent's start did not shield it; a record written before
	// this field existed therefore stays without it until a new slot replaces it.
	SecretShielded bool `json:"secretShielded,omitempty"`
	// SamTools holds, by chat, the SAM tools this service keeps for the slot (sam_tools.go): the real
	// endpoint and token, the stand-in the slot holds instead, and the port of the chat's listener
	// inside the slot's network. Absent (a record from an earlier service, or a chat delivered before
	// it) means the chat holds its token itself, as before.
	SamTools map[string]SlotSamTools `json:"samTools,omitempty"`
	// LocalSamTools: the slot's agent was started by this service from its own binary (start), so it
	// takes SAM tools at a local address with a stand-in. A slot whose agent an earlier service
	// started, still running after an update, keeps the direct configuration until its next start.
	// An earlier service does not know the field and drops it when it writes the record.
	LocalSamTools bool `json:"localSamTools,omitempty"`
	// CallerCheckReady: the slot's agent hands the stand-in on to its coding agent (proxySessionTools).
	CallerCheckReady bool `json:"callerCheckReady,omitempty"`
}

// createRequest is the part of SAM's create call the supervisor needs. The whole call goes to the
// slot's agent unchanged.
type createRequest struct {
	WorkspaceID   string `json:"workspaceId"`
	ProjectID     string `json:"projectId"`
	Repository    string `json:"repository"`
	Branch        string `json:"branch"`
	CallbackToken string `json:"callbackToken"`
	// Continues is the workspace this chat had before it slept.
	Continues string `json:"continuesWorkspaceId"`
}

// asleep reports that only files are left of the workspace.
func (s *Slot) asleep() bool { return !s.KeptAt.IsZero() && !s.Deleting }

type slotManager struct {
	layout   Layout
	cp       *controlPlane
	id       *Identity
	launcher launcher
	// http reaches the agents of the slots, which must not send the supervisor elsewhere on the machine.
	http *http.Client
	// prepared is closed once this machine had its chance to install the shared agents.
	prepared chan struct{}
	// removed is set while SAM no longer knows this machine. Its workspaces then stop, because SAM
	// may continue their chats elsewhere, and their files stay.
	removed atomic.Bool
	// answered is closed when SAM first says whether it still knows this machine.
	answered chan struct{}
	once     sync.Once

	mu    sync.Mutex
	slots map[string]*Slot
	// addresses is where each running slot answers. It changes with every start, so it is not stored.
	addresses map[string]string
	// busy serializes work on one workspace without holding mu across process starts.
	busy map[string]*sync.Mutex
	// chatLifecycle serializes the stops and resumes of a workspace's chats across their call to the
	// slot's agent, which serializes them the same way (sam_tools.go, chatLifecycleLock).
	chatLifecycle map[string]*sync.Mutex
	// starting holds how to stop each workspace that is being created right now.
	starting map[string]context.CancelFunc
	// deleted holds the workspaces SAM deleted since the service started. Their create call may
	// still be on its way, and SAM never deletes twice.
	deleted map[string]bool
	// tidying is held while kept files are cleaned up, which may take longer than SAM's next answer.
	tidying sync.Mutex
	// meters hold what each running slot has used so far.
	meters map[string]*meter
	// restarting counts the slots that settle starts right now.
	restarting int
	// held is open while an update of the owner's tools keeps workspaces from starting (holdStarts).
	held  chan struct{}
	tools *toolKeeper
	// samTools are the slots' SAM tools listeners (sam_tools.go).
	samTools *samToolsListeners
	// diskPercent is how full the machine's disk is. A test sets its own.
	diskPercent func() (float64, error)
}

func newSlotManager(layout Layout, cp *controlPlane, l launcher) *slotManager {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DialContext = func(ctx context.Context, _, address string) (net.Conn, error) { return l.Dial(ctx, address) }
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return &slotManager{layout: layout, cp: cp, id: cp.id, launcher: l, http: client, prepared: make(chan struct{}), answered: make(chan struct{}),
		slots: map[string]*Slot{}, addresses: map[string]string{}, busy: map[string]*sync.Mutex{}, chatLifecycle: map[string]*sync.Mutex{},
		starting: map[string]context.CancelFunc{}, deleted: map[string]bool{}, meters: map[string]*meter{}, tools: newToolKeeper(), samTools: newSamToolsListeners(cp.id.ControlPlaneURL), diskPercent: diskPercent}
}

// beginStart marks a workspace as being created until the returned function runs. Deleting the
// workspace ends ctx.
func (m *slotManager) beginStart(base context.Context, workspaceID string) (ctx context.Context, done func()) {
	ctx, cancel := context.WithCancel(base)
	m.mu.Lock()
	defer m.mu.Unlock()
	m.starting[workspaceID] = cancel
	return ctx, func() {
		cancel()
		m.mu.Lock()
		defer m.mu.Unlock()
		delete(m.starting, workspaceID)
	}
}

func (m *slotManager) cancelStart(workspaceID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if cancel := m.starting[workspaceID]; cancel != nil {
		cancel()
	}
}

func (m *slotManager) startingCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.starting)
}

// change updates a slot's record on disk and in memory. Without a record there is nothing to do.
func (m *slotManager) change(workspaceID string, apply func(*Slot)) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	stored := m.slots[workspaceID]
	if stored == nil {
		return nil
	}
	apply(stored)
	return writeJSONFile(m.layout.SlotFile(workspaceID), stored)
}

// get and list return copies: the stored slot changes under mu. They leave out sleeping workspaces.
func (m *slotManager) get(workspaceID string) *Slot {
	m.mu.Lock()
	defer m.mu.Unlock()
	slot := m.slots[workspaceID]
	if slot == nil || slot.asleep() {
		return nil
	}
	found := *slot
	found.SamTools = cloneSamTools(slot.SamTools)
	return &found
}

func (m *slotManager) list() []*Slot {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]*Slot, 0, len(m.slots))
	for _, slot := range m.slots {
		if slot.asleep() {
			continue
		}
		found := *slot
		found.SamTools = cloneSamTools(slot.SamTools)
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
	if m.deleted[req.WorkspaceID] {
		return nil, false, errors.New("this workspace was deleted")
	}
	if existing := m.slots[req.WorkspaceID]; existing != nil {
		if existing.Deleting || existing.asleep() {
			return nil, false, errors.New("this workspace was deleted")
		}
		found := *existing
		return &found, false, nil
	}
	if validWorkspaceID(req.Continues) != nil || req.Continues == req.WorkspaceID {
		req.Continues = ""
	}
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return nil, false, err
	}
	slot = &Slot{WorkspaceID: req.WorkspaceID, ProjectID: req.ProjectID, Repository: req.Repository,
		Branch: req.Branch, CallbackToken: req.CallbackToken, Continues: req.Continues, Secret: hex.EncodeToString(secret), CreatedAt: time.Now().UTC(),
		SecretShielded: m.launcher.ShieldsSecret()}
	if err := writeJSONFile(m.layout.SlotFile(slot.WorkspaceID), slot); err != nil {
		return nil, false, err
	}
	stored := *slot
	m.slots[slot.WorkspaceID] = &stored
	return slot, true, nil
}

// environment is everything a slot's agent is told. The node token is not in it: CALLBACK_TOKEN is
// the slot's own secret, which only the broker accepts.
func (m *slotManager) environment(slot *Slot, at place) []string {
	dir := at.Dir
	home, work, state := filepath.Join(dir, "home"), filepath.Join(dir, "work"), filepath.Join(dir, "state")
	path := strings.Join(slices.Concat([]string{
		filepath.Join(home, ".npm-global", "bin"), filepath.Join(home, ".local", "bin"), filepath.Join(dir, "bin"),
		filepath.Join(m.layout.Agents(), "bin"), filepath.Join(m.layout.Node(), "bin"),
	}, at.Path, []string{"/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"}), ":")
	broker := "http://127.0.0.1:" + strconv.Itoa(at.Ports.Broker) + "/slots/" + slot.WorkspaceID
	return append([]string{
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
		brokerPortEnv + "=" + strconv.Itoa(at.Ports.Broker),
		"NODE_CONTROL_PLANE_URL=" + broker,
		"CALLBACK_TOKEN=" + slot.Secret,
		"CONTAINER_MODE=false",
		"PORT_SCAN_ENABLED=false",
		"VM_AGENT_HOST=127.0.0.1",
		"VM_AGENT_PROTOCOL=http",
		"VM_AGENT_PORT=" + strconv.Itoa(at.Ports.Agent),
		"VM_AGENT_TUNNEL_ENABLED=true",
		"VM_AGENT_TUNNEL_PORT=" + strconv.Itoa(at.Ports.Tunnel),
		"WORKSPACE_DIR=" + work,
		"CONTAINER_WORK_DIR=" + work,
		"GIT_CREDENTIAL_HELPER_PATH=" + filepath.Join(dir, "bin", "git-credential-sam"),
		// Outside HOME: snapshots capture HOME, and this is the machine's state, not the user's.
		"PERSISTENCE_DB_PATH=" + filepath.Join(state, "state.db"),
		"EVENTSTORE_DB_PATH=" + filepath.Join(state, "events.db"),
		"METRICS_DB_PATH=" + filepath.Join(state, "metrics.db"),
		"BOOTSTRAP_STATE_PATH=" + filepath.Join(state, "bootstrap-state.json"),
		config.EnvResourceUsageURL + "=" + broker + "/usage",
		"RESOURCE_HISTORY_SPOOL_DIR=" + filepath.Join(state, "resource-history"),
		"RESUME_SESSIONS_ON_START=true",
		"WORKSPACE_FILES_KEPT=" + strconv.FormatBool(slot.HasFiles),
		"HOME=" + home,
		"NPM_CONFIG_PREFIX=" + filepath.Join(home, ".npm-global"),
		"SAM_AGENT_HOME=" + filepath.Join(home, ".local"),
		"SHELL=/bin/bash",
		"PATH=" + path,
	}, at.Env...)
}

// start launches the slot's agent and waits until it answers. It is also how a slot comes back
// after a reboot: the repository and the agent's own state are still in its directory. The caller
// holds the slot's lock.
func (m *slotManager) start(ctx context.Context, slot *Slot) error {
	dir := m.layout.SlotDir(slot.WorkspaceID)
	at, err := m.launcher.Prepare(dir)
	if err != nil {
		return err
	}
	// Before the slot's user runs anything: its SAM tools ports must be root's (sam_tools_ports.go).
	if err := m.holdSamToolsPorts(slot.WorkspaceID); err != nil {
		return err
	}
	if dir, err = filepath.EvalSymlinks(dir); err != nil {
		return err
	}
	for _, sub := range []string{"", "home", "work", "state", "bin", "run"} {
		path := filepath.Join(dir, sub)
		if err := os.MkdirAll(path, 0o700); err != nil {
			return err
		}
		if os.Geteuid() == 0 {
			if err := giveFolder(path, at.UserID); err != nil {
				return err
			}
		}
	}
	env := m.environment(slot, at)
	for _, entry := range env {
		if strings.ContainsAny(entry, "\r\n") {
			return errors.New("a workspace setting contains a line break")
		}
	}
	if err := writePrivate(m.layout.SlotEnv(slot.WorkspaceID), []byte(strings.Join(env, "\n")+"\n")); err != nil {
		return err
	}
	spec := launchSpec{WorkspaceID: slot.WorkspaceID, Binary: m.layout.Binary(),
		EnvFile: m.layout.SlotEnv(slot.WorkspaceID), Dir: dir, Network: m.slotNetwork(slot.WorkspaceID)}
	// Before the start: a start without the protection exposes the secret even if it then fails.
	// No launcher today both shields some slots and not others; this keeps the record right if one does.
	if !m.launcher.ShieldsSecret() {
		if err := m.change(slot.WorkspaceID, func(s *Slot) { s.SecretShielded = false }); err != nil {
			return err
		}
	}
	// The agent about to start is spec.Binary, this service's own.
	if err := m.change(slot.WorkspaceID, func(s *Slot) { s.LocalSamTools, s.CallerCheckReady = true, true }); err != nil {
		return err
	}
	address, err := m.launcher.Start(ctx, spec)
	if err != nil {
		return err
	}
	m.setAddress(slot.WorkspaceID, address)
	deadline := time.Now().Add(slotStartTimeout)
	for !m.healthy(ctx, address) {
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

// giveFolder changes the owner of a folder that the slot can swap for something else at any moment. A
// link, or another name of a file of root, stays with whoever has it.
func giveFolder(path string, userID int) error {
	folder, err := os.OpenFile(path, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if errors.Is(err, syscall.ELOOP) || errors.Is(err, syscall.ENOTDIR) {
		return nil
	}
	if err != nil {
		return err
	}
	defer folder.Close()
	return folder.Chown(userID, userID)
}

// slotURL is never encrypted: it does not leave this machine.
func slotURL(address, path string) string {
	return (&url.URL{Scheme: "http", Host: address, Path: path}).String()
}

func (m *slotManager) healthy(ctx context.Context, address string) bool {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, slotURL(address, "/health"), nil)
	if err != nil {
		return false
	}
	resp, err := m.http.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

// remove ends the slot's processes and deletes its files, then proves both. A chat that only sleeps
// keeps its files. It is safe to repeat, and needs no record: one that became unreadable must not
// leave its workspace behind. The caller holds the slot's lock.
func (m *slotManager) remove(ctx context.Context, workspaceID string) error {
	if err := validWorkspaceID(workspaceID); err != nil {
		return err
	}
	if m.sleeping(workspaceID) != nil {
		return nil // SAM asks again after a lost answer
	}
	// The chats' tokens go first: nothing may reach SAM as this workspace from now on.
	if err := m.change(workspaceID, func(s *Slot) { s.Deleting, s.SamTools = true, nil }); err != nil {
		return err
	}
	m.closeSamTools(workspaceID)
	if err := m.launcher.Remove(ctx, workspaceID); err != nil {
		return err
	}
	dir := m.layout.SlotDir(workspaceID)
	if slot := m.get(workspaceID); slot != nil {
		if slot.KeepFiles && exists(dir) {
			return m.keepFiles(slot)
		}
		if err := m.giveBack(slot); err != nil {
			return err
		}
	}
	if err := m.layout.deleteSlotDir(ctx, workspaceID); err != nil {
		return err
	}
	return m.forgetRemoved(ctx, workspaceID)
}

// forget deletes what the supervisor itself wrote down about a slot.
func (m *slotManager) forget(workspaceID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, file := range []string{m.layout.SlotEnv(workspaceID), m.layout.SlotLog(workspaceID), m.layout.SlotFile(workspaceID)} {
		if err := os.Remove(file); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	delete(m.slots, workspaceID)
	delete(m.addresses, workspaceID)
	delete(m.meters, workspaceID)
	m.releaseSamToolsPorts(workspaceID)
	m.forgetSamToolsReports(workspaceID)
	return nil
}

// giveUp tells SAM why the workspace never started and then removes it. Until SAM has heard it, the
// record stays and settle tries again. If SAM refuses, the workspace is not one it still waits for:
// it did start just before the service ended, or is being deleted. Then SAM decides. The caller
// holds the slot's lock.
func (m *slotManager) giveUp(ctx context.Context, slot *Slot) error {
	path := "/api/workspaces/" + url.PathEscape(slot.WorkspaceID) + "/provisioning-failed"
	message := map[string]string{"errorMessage": "This machine could not start the workspace: " + slot.Failure}
	err := m.cp.post(ctx, path, slot.CallbackToken, message, nil)
	var refused *statusError
	if errors.As(err, &refused) && refused.status/100 == 4 {
		slog.Warn("machine: SAM does not wait for this workspace any more", "workspaceId", slot.WorkspaceID, "error", err)
		return m.change(slot.WorkspaceID, func(s *Slot) { s.Failure, s.HandedOver = "", true })
	}
	if err != nil {
		return fmt.Errorf("failure not reported yet: %w", err)
	}
	return m.remove(ctx, slot.WorkspaceID)
}
