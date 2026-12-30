package machine

// SAM tools for the chats of a slot (idea 01MAXAHEFM7GTP8V7VBYKQZ26A). A chat's coding agent and the
// slot's own agent share one user, so neither may hold the chat's SAM MCP token. The control plane
// delivers it in two calls that pass through this service: a session's creation and its start. For
// SAM's own entry this service opens a listener inside the slot's network namespace, keeps the real
// endpoint and token in the slot's record (State()/slots, root only, never mounted into a slot), and
// passes the entry on as http://127.0.0.1:<port>/mcp with a stand-in in place of the token. The
// listener adds the real token to every request (internal/samtools).
//
// The stand-in is no credential: SAM refuses it, and the listener replaces whatever a client sends.
// On a Mac, whose loopback every account shares, the listener first refuses a caller that does not
// present the chat's own stand-in (sam_tools_caller.go). Otherwise it only lets the broker recognise the session when the slot's agent renews the token
// (renewSamToolsToken): the broker swaps it for the real token and keeps the renewed one. After a
// restart or rebuild this service rotates the real tokens itself (rotateSamTools). Token handling is
// in sam_tools_tokens.go.

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/mcptoken"
	"github.com/workspace/vm-agent/internal/samtools"
)

const (
	// standInPrefix marks a stand-in, so the broker can tell it from a real token that a slot started
	// before this change still holds, and the slot's agent can tell its entry is proxied here.
	standInPrefix = acp.SamToolsStandInPrefix
	// samToolsRotationBudget bounds rotating a workspace's tokens before its restart goes on.
	samToolsRotationBudget = 20 * time.Second
	// samToolsQueryTimeout bounds finding a slot's network namespace.
	samToolsQueryTimeout = 10 * time.Second
)

// SlotSamTools is one chat's SAM tools as this service keeps them. The address (Port) and the
// stand-in stay the chat's for as long as it is recorded, whatever SAM delivers: the slot's agent then
// holds the same entry whether or not it took a delivery, and nothing here needs undoing when it
// refuses one.
type SlotSamTools struct {
	Endpoint string `json:"endpoint"`
	Token    string `json:"token"`
	StandIn  string `json:"standIn"`
	Port     int    `json:"port"`
	// Delivered names the delivery the chat's token came from (deliveryOf the token SAM sent). A
	// renewal or rotation replaces Token but not Delivered, so SAM repeating that delivery keeps the
	// newer token, and a stop or resume applies to the delivery it was answered for only.
	Delivered string `json:"delivered,omitempty"`
	// Stopped: the chat was stopped. Its listener stays closed until the chat resumes from the slot's
	// own copy of the address (resumeSessionTools) or is started again with a new delivery.
	Stopped bool `json:"stopped,omitempty"`
	// AIRoute is the chat's local AI route (sam_tools_ai.go), kept across deliveries like StandIn.
	AIRoute SlotAIRoute `json:"aiRoute,omitzero"`
}

// activeSamTools are the chats whose listeners should be open.
func activeSamTools(chats map[string]SlotSamTools) map[string]SlotSamTools {
	active := map[string]SlotSamTools{}
	for sessionID, chat := range chats {
		if !chat.Stopped {
			active[sessionID] = chat
		}
	}
	return active
}

// samToolsListeners are the open listeners of the slots, by workspace and chat.
type samToolsListeners struct {
	mu    sync.Mutex
	slots map[string]*slotListeners
	// blocks are the ports root holds for slots that share the machine's network (sam_tools_ports.go).
	blocks map[string]*portBlock
	// unguarded: what keeps listeners to their slot was not in force at the last check
	// (sam_tools_guard.go). No listener adds a token meanwhile.
	unguarded atomic.Bool
	// guardEvery is how often watchSamTools runs (samToolsGuardInterval).
	guardEvery time.Duration
	// watchOnce starts watchSamTools once per manager; watchDone closes when it has ended.
	watchOnce sync.Once
	watchDone chan struct{}
	// guardMu lets one check run at a time, so an older result cannot replace a newer one.
	guardMu sync.Mutex
	// probes are the guard's own ports (launcher.SamToolsProbes) that root holds.
	probes    map[int]*heldPort
	reportMu  sync.Mutex
	reported  map[string]bool
	config    samtools.Config
	rotator   mcptoken.Rotator
	newSecret func() (string, error)
	// open opens a listener; a test chooses the free port the system would offer.
	open func(samtools.Config, samtools.ContainerNamespace, int, samtools.Upstream) (*samtools.Proxy, error)
}

type slotListeners struct {
	namespace string
	proxies   map[string]*samtools.Proxy
}

func newSamToolsListeners(controlPlaneURL string) *samToolsListeners {
	return &samToolsListeners{
		slots:      map[string]*slotListeners{},
		blocks:     map[string]*portBlock{},
		reported:   map[string]bool{},
		guardEvery: samToolsGuardInterval(os.Getenv),
		config: samtools.Config{
			Transport:         config.NewSamToolsProxyTransport(config.DefaultSamToolsProxyResponseHeaderTimeout, config.DefaultSamToolsProxyMaxIdleConnsPerHost),
			ReadHeaderTimeout: config.DefaultSamToolsProxyReadHeaderTimeout,
			IdleTimeout:       config.DefaultSamToolsProxyIdleTimeout,
		},
		rotator: mcptoken.Rotator{
			ControlPlaneURL: controlPlaneURL,
			Client:          config.NewControlPlaneClient,
			Timeout:         config.DefaultMcpTokenRotationTimeout,
			MaxAttempts:     config.DefaultMcpTokenRotationMaxAttempts,
			RetryDelay:      config.DefaultMcpTokenRotationRetryDelay,
		},
		newSecret: newStandIn,
		open:      samtools.OpenAt,
	}
}

// deliveryOf names a delivery by its token, without keeping a second copy of the token.
func deliveryOf(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func newStandIn() (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return standInPrefix + base64.RawURLEncoding.EncodeToString(raw), nil
}

// upstream reads the chat's endpoint and token from the slot's record at every request, so a renewed
// or rotated token is used from the next request on.
func (m *slotManager) samToolsUpstream(workspaceID, sessionID string) samtools.Upstream {
	return func() (string, string, bool) {
		if m.samTools.unguarded.Load() {
			return "", "", false
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		slot := m.slots[workspaceID]
		if slot == nil || slot.Deleting {
			return "", "", false
		}
		chat, ok := slot.SamTools[sessionID]
		return chat.Endpoint, chat.Token, ok && !chat.Stopped && chat.Token != ""
	}
}

// openSamTools opens the slot's recorded listeners inside ns at their recorded ports. Listeners of an
// earlier network are closed first; in the same network the open ones are left alone (a chat's
// requests in flight are not cut), only missing ones are opened and ones whose chat is no longer
// recorded are closed. A listener that cannot open is logged and tried again by the next check; its
// chat's agent is configured with that address, so no other port would help.
func (m *slotManager) openSamTools(workspaceID string, ns samtools.ContainerNamespace, chats map[string]SlotSamTools) {
	l := m.samTools
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.unguarded.Load() {
		return // the next check that passes opens them
	}
	open := l.slots[workspaceID]
	if open != nil && open.namespace != ns.ID {
		l.closeLocked(workspaceID)
		open = nil
	}
	if len(chats) == 0 {
		l.closeLocked(workspaceID)
		return
	}
	if open == nil {
		open = &slotListeners{namespace: ns.ID, proxies: map[string]*samtools.Proxy{}}
		l.slots[workspaceID] = open
	}
	for sessionID, proxy := range open.proxies {
		if _, ok := chats[sessionID]; !ok {
			_ = proxy.Close()
			delete(open.proxies, sessionID)
		}
	}
	for sessionID, chat := range chats {
		if open.proxies[sessionID] != nil {
			continue
		}
		proxy, err := l.openAt(workspaceID, ns, chat.Port, m.samToolsChat(workspaceID, sessionID))
		if err != nil {
			slog.Error("machine: SAM tools listener did not open; the chat has no SAM tools until it does",
				"workspaceId", workspaceID, "sessionId", sessionID, "port", chat.Port, "error", err)
			continue
		}
		open.proxies[sessionID] = proxy
	}
}

// ensureSamTools reopens a running slot's listeners when they are not open in its current network:
// after this service restarted, or when the slot's container changed without it.
func (m *slotManager) ensureSamTools(ctx context.Context, workspaceID string) error {
	slot := m.get(workspaceID)
	if slot == nil {
		return nil
	}
	// The block is root's whether or not a chat uses it now: the next chat must find it free.
	if err := m.holdSamToolsPorts(workspaceID); err != nil {
		return fmt.Errorf("SAM tools ports not held: %w", err)
	}
	chats := activeSamTools(slot.SamTools)
	if len(chats) == 0 {
		m.closeSamTools(workspaceID)
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, samToolsQueryTimeout)
	defer cancel()
	ns, err := m.launcher.Namespace(ctx, workspaceID)
	if err != nil {
		return fmt.Errorf("SAM tools listeners not checked: %w", err)
	}
	l := m.samTools
	l.mu.Lock()
	open := l.slots[workspaceID]
	current := open != nil && open.namespace == ns.ID && len(open.proxies) == len(chats)
	for sessionID := range chats {
		current = current && open.proxies[sessionID] != nil
	}
	l.mu.Unlock()
	if !current {
		if err := m.guardSamTools(ctx); err != nil {
			return nil // recorded; the listeners stay closed until the check passes
		}
		slog.Info("machine: opening the SAM tools listeners of a running slot", "workspaceId", workspaceID)
		m.openSamTools(workspaceID, ns, chats)
		// The container may have started again meanwhile; its listeners would then sit in a
		// namespace nobody uses. The next check opens them in the new one.
		if again, err := m.launcher.Namespace(ctx, workspaceID); err != nil || again.ID != ns.ID {
			m.closeSamTools(workspaceID)
		}
	}
	return nil
}

func (m *slotManager) closeSamTools(workspaceID string) {
	m.samTools.mu.Lock()
	defer m.samTools.mu.Unlock()
	m.samTools.closeLocked(workspaceID)
}

func (l *samToolsListeners) closeLocked(workspaceID string) {
	if open := l.slots[workspaceID]; open != nil {
		for _, proxy := range open.proxies {
			_ = proxy.Close()
		}
	}
	delete(l.slots, workspaceID)
}

// proxySessionTools takes the real SAM MCP token out of a session's creation or start before it
// reaches the slot, and returns the body to pass on. An error means the slot's record could not be
// written; the call must then not reach the slot at all. The chat's address and stand-in do not
// change with a delivery (SlotSamTools), so the slot's agent holds the right entry whether or not it
// takes this one; refusedSessionTools handles a chat that is not running after a refusal.
func (m *slotManager) proxySessionTools(ctx context.Context, workspaceID, sessionID string, body []byte) ([]byte, error) {
	var fields map[string]json.RawMessage
	if json.Unmarshal(body, &fields) != nil || len(fields["mcpServers"]) == 0 {
		return body, nil // the slot's agent answers for a body it cannot read
	}
	var raw []json.RawMessage
	var entries []acp.McpServerEntry
	if json.Unmarshal(fields["mcpServers"], &raw) != nil || json.Unmarshal(fields["mcpServers"], &entries) != nil || len(raw) != len(entries) {
		return body, nil
	}
	index := -1
	for i, name := range acp.ResolveMcpServerNames(entries) {
		if name == acp.SamMcpServerName && strings.TrimSpace(entries[i].Token) != "" {
			index = i
		}
	}
	if index < 0 || !samtools.UsableEndpoint(entries[index].URL) {
		return body, nil // nothing to keep, or an endpoint no listener forwards to (as on rented VMs)
	}
	defer m.lock(workspaceID)()
	if slot := m.get(workspaceID); slot == nil || !slot.LocalSamTools {
		return body, nil // the slot's agent predates SAM tools at a local address (Slot.LocalSamTools)
	} else if m.launcher.SamToolsNeedsStandIn() && !slot.CallerCheckReady {
		// An agent from before the Mac's caller check marks LocalSamTools but drops the stand-in that
		// check needs: its chats keep the direct configuration until the slot's next start.
		return body, nil
	}
	url, standIn, err := m.openSessionTools(ctx, workspaceID, sessionID, entries[index])
	switch {
	case errors.Is(err, errRecordNotWritten):
		return nil, err
	case err != nil:
		// Code in the slot can cause each of these (stop its container, take the port), so the chat
		// goes without SAM tools rather than with the token.
		m.reportSamTools(workspaceID, "sam_tools_withheld:"+sessionID,
			"a chat started without SAM tools: its local address could not be opened safely: "+err.Error())
		raw = append(raw[:index:index], raw[index+1:]...)
	default:
		var entry map[string]json.RawMessage
		if err := json.Unmarshal(raw[index], &entry); err != nil {
			return nil, err
		}
		entry["url"], _ = json.Marshal(url)
		entry["token"], _ = json.Marshal(standIn)
		if raw[index], err = json.Marshal(entry); err != nil {
			return nil, err
		}
	}
	if fields["mcpServers"], err = json.Marshal(raw); err != nil {
		return nil, err
	}
	return json.Marshal(fields)
}

var errRecordNotWritten = errors.New("the slot's record could not be written")

// openSessionTools opens (or keeps) the chat's listener and records its real endpoint and token.
// The caller holds the slot's lock.
func (m *slotManager) openSessionTools(ctx context.Context, workspaceID, sessionID string, entry acp.McpServerEntry) (url, standIn string, err error) {
	slot := m.get(workspaceID)
	if slot == nil || slot.Deleting {
		return "", "", errors.New("the workspace has no slot here")
	}
	ctx, cancel := context.WithTimeout(ctx, samToolsQueryTimeout)
	defer cancel()
	ns, err := m.launcher.Namespace(ctx, workspaceID)
	if err != nil {
		return "", "", err
	}
	allowed, err := m.launcher.SamToolsPorts(workspaceID)
	if err != nil {
		return "", "", err
	}
	if err := m.holdSamToolsPorts(workspaceID); err != nil {
		return "", "", err
	}
	// Before the listener opens: on a Mac only the packet filter keeps it to this chat.
	if err := m.guardSamTools(ctx); err != nil {
		return "", "", err
	}
	// The stand-in and port stay; the token is settled when the entry is written, since a renewal or
	// rotation may store a newer one while the listener opens.
	recorded := slot.SamTools[sessionID]
	chat := SlotSamTools{Endpoint: entry.URL, Token: entry.Token, Delivered: deliveryOf(entry.Token), StandIn: recorded.StandIn}
	if chat.StandIn == "" {
		if chat.StandIn, err = m.samTools.newSecret(); err != nil {
			return "", "", err
		}
	}
	proxy, err := m.sessionListener(workspaceID, sessionID, ns, recorded.Port, otherChatPorts(slot.SamTools, sessionID), allowed)
	if err != nil {
		return "", "", err
	}
	// The container may have started again while the listener opened: it would then sit in a
	// namespace nobody uses.
	if again, err := m.launcher.Namespace(ctx, workspaceID); err != nil || again.ID != ns.ID {
		m.dropSessionListener(workspaceID, sessionID)
		return "", "", fmt.Errorf("the slot's container changed while its listener opened: %v", err)
	}
	chat.Port = proxy.Port()
	var previous SlotSamTools
	var hadPrevious bool
	if err := m.change(workspaceID, func(s *Slot) {
		if s.SamTools == nil {
			s.SamTools = map[string]SlotSamTools{}
		}
		previous, hadPrevious = s.SamTools[sessionID]
		chat.AIRoute = previous.AIRoute // read here: a route granted while the listener opened stays
		// SAM repeating a delivery (a call whose answer it lost) after a renewal or rotation replaced
		// the token: the newer token stays. Decided here, under the lock renewals and rotations
		// store with, so one stored while the listener opened is not written over.
		if hadPrevious && previous.Endpoint == chat.Endpoint && previous.Delivered == chat.Delivered && previous.Token != "" {
			chat.Token = previous.Token
		}
		s.SamTools[sessionID] = chat
	}); err != nil {
		// change() applied the entry in memory before the write failed. The call never reaches the
		// slot, so the entry is put back: the next check must not open a listener for it.
		m.forgetUnwrittenSamTools(workspaceID, sessionID, previous, hadPrevious)
		if !hadPrevious || previous.Stopped || previous.Port != chat.Port {
			m.dropSessionListener(workspaceID, sessionID)
		}
		return "", "", fmt.Errorf("%w: %v", errRecordNotWritten, err)
	}
	return proxy.URL(), chat.StandIn, nil
}

// otherChatPorts are the ports recorded for the slot's other chats, open or not: a stopped chat's
// agent still has its address, and resumes with it.
func otherChatPorts(chats map[string]SlotSamTools, sessionID string) map[int]bool {
	ports := map[int]bool{}
	for id, chat := range chats {
		if id != sessionID && chat.Port != 0 {
			ports[chat.Port] = true
		}
	}
	return ports
}

// forgetUnwrittenSamTools puts back, in memory only, the chat's entry from before a record write
// that failed.
func (m *slotManager) forgetUnwrittenSamTools(workspaceID, sessionID string, previous SlotSamTools, hadPrevious bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	stored := m.slots[workspaceID]
	if stored == nil || stored.SamTools == nil {
		return
	}
	if hadPrevious {
		stored.SamTools[sessionID] = previous
	} else {
		delete(stored.SamTools, sessionID)
	}
}

// samToolsPortTries bounds how often a new listener asks for another free port when the one it got
// belongs to another chat of the slot.
const samToolsPortTries = 16

// sessionListener returns the chat's listener in ns, opening it at port, or at a free port when that
// one is taken or none was recorded. A free port must not be one recorded for another chat (taken):
// that chat's agent would reach this chat's listener with its own address. allowed, when not nil, are
// the only ports the slot may use (its held block on a Mac); none free means no listener.
func (m *slotManager) sessionListener(workspaceID, sessionID string, ns samtools.ContainerNamespace, port int, taken map[int]bool, allowed []int) (*samtools.Proxy, error) {
	l := m.samTools
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.unguarded.Load() {
		return nil, errFilterMissing // a newer check failed after this chat's passed
	}
	open := l.slots[workspaceID]
	if open != nil && open.namespace != ns.ID {
		l.closeLocked(workspaceID)
		open = nil
	}
	if open == nil {
		open = &slotListeners{namespace: ns.ID, proxies: map[string]*samtools.Proxy{}}
		l.slots[workspaceID] = open
	}
	if proxy := open.proxies[sessionID]; proxy != nil {
		return proxy, nil
	}
	chat := m.samToolsChat(workspaceID, sessionID)
	if allowed != nil {
		return l.openAmong(workspaceID, sessionID, ns, port, taken, allowed, chat)
	}
	if port != 0 && !taken[port] {
		if proxy, err := l.openChat(l.config, ns, port, chat); err == nil {
			open.proxies[sessionID] = proxy
			return proxy, nil
		}
	}
	// Ports refused are held open until a good one is found, so the next ask cannot return them.
	var refused []*samtools.Proxy
	defer func() {
		for _, proxy := range refused {
			_ = proxy.Close()
		}
	}()
	for range samToolsPortTries {
		proxy, err := l.openChat(l.config, ns, 0, chat)
		if err != nil {
			return nil, err
		}
		if taken[proxy.Port()] {
			refused = append(refused, proxy)
			continue
		}
		open.proxies[sessionID] = proxy
		return proxy, nil
	}
	return nil, errors.New("no free port that no other chat of the slot has")
}

func (m *slotManager) dropSessionListener(workspaceID, sessionID string) {
	l := m.samTools
	l.mu.Lock()
	defer l.mu.Unlock()
	if open := l.slots[workspaceID]; open != nil && open.proxies[sessionID] != nil {
		_ = open.proxies[sessionID].Close()
		delete(open.proxies, sessionID)
	}
}
