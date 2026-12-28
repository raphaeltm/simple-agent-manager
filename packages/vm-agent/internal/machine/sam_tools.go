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
// It only lets the broker recognise the session when the slot's agent renews the token
// (renewSamToolsToken): the broker swaps it for the real token and keeps the renewed one. After a
// restart or rebuild this service rotates the real tokens itself (rotateSamTools).

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"strings"
	"sync"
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

// errNoSlotNetwork: the launcher's slots share the machine's network (an own Mac), where a listener
// on the loopback address would be reachable by every user. Their chats keep the direct
// configuration until they get a transport of their own.
var errNoSlotNetwork = errors.New("slots of this machine share its network")

// SlotSamTools is one chat's SAM tools as this service keeps them.
type SlotSamTools struct {
	Endpoint string `json:"endpoint"`
	Token    string `json:"token"`
	StandIn  string `json:"standIn"`
	Port     int    `json:"port"`
	// Stopped: the chat was stopped. Its listener stays closed until the chat resumes from the slot's
	// own copy of the address (resumeSessionTools) or is started again with a new delivery.
	Stopped bool `json:"stopped,omitempty"`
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
	mu        sync.Mutex
	slots     map[string]*slotListeners
	config    samtools.Config
	rotator   mcptoken.Rotator
	newSecret func() (string, error)
}

type slotListeners struct {
	namespace string
	proxies   map[string]*samtools.Proxy
}

func newSamToolsListeners(controlPlaneURL string) *samToolsListeners {
	return &samToolsListeners{
		slots: map[string]*slotListeners{},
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
	}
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
		proxy, err := samtools.OpenAt(l.config, ns, chat.Port, m.samToolsUpstream(workspaceID, sessionID))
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
	chats := activeSamTools(slot.SamTools)
	if len(chats) == 0 {
		m.closeSamTools(workspaceID)
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, samToolsQueryTimeout)
	defer cancel()
	ns, err := m.launcher.Namespace(ctx, workspaceID)
	if errors.Is(err, errNoSlotNetwork) {
		return nil
	}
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

// stoppingSessionTools returns the stand-in a chat has before its stop is passed on, so the stop can
// be applied to that delivery only (stopSessionTools).
func (m *slotManager) stoppingSessionTools(workspaceID, sessionID string) string {
	slot := m.get(workspaceID)
	if slot == nil {
		return ""
	}
	return slot.SamTools[sessionID].StandIn
}

// stopSessionTools closes a stopped chat's listener and marks it stopped, unless a new delivery has
// replaced the entry since (its stand-in then differs). The token stays: a stopped chat can resume
// from the slot's own copy of its address, with no new delivery (resumeSessionTools). A suspended
// chat keeps its listener open.
func (m *slotManager) stopSessionTools(workspaceID, sessionID, standIn string) {
	if standIn == "" {
		return
	}
	defer m.lock(workspaceID)()
	slot := m.get(workspaceID)
	if slot == nil || slot.SamTools[sessionID].StandIn != standIn {
		return
	}
	m.dropSessionListener(workspaceID, sessionID)
	if err := m.change(workspaceID, func(s *Slot) {
		if chat, ok := s.SamTools[sessionID]; ok && chat.StandIn == standIn {
			chat.Stopped = true
			s.SamTools[sessionID] = chat
		}
	}); err != nil {
		slog.Error("machine: a stopped chat is not marked stopped; its listener reopens at the next check",
			"workspaceId", workspaceID, "sessionId", sessionID, "error", err)
	}
}

// resumeSessionTools reopens a stopped chat's listener at the address its agent already has, before
// the resume reaches the slot. It returns the stand-in it resumed ("" when the chat was not stopped
// here), so a refused resume can stop it again.
func (m *slotManager) resumeSessionTools(ctx context.Context, workspaceID, sessionID string) string {
	defer m.lock(workspaceID)()
	slot := m.get(workspaceID)
	if slot == nil || slot.Deleting {
		return ""
	}
	chat, ok := slot.SamTools[sessionID]
	if !ok || !chat.Stopped {
		return ""
	}
	if err := m.change(workspaceID, func(s *Slot) {
		if c, ok := s.SamTools[sessionID]; ok && c.StandIn == chat.StandIn {
			c.Stopped = false
			s.SamTools[sessionID] = c
		}
	}); err != nil {
		slog.Error("machine: a resumed chat's SAM tools stay stopped", "workspaceId", workspaceID, "sessionId", sessionID, "error", err)
		return ""
	}
	if err := m.ensureSamTools(ctx, workspaceID); err != nil {
		slog.Error("machine: a resumed chat's SAM tools listener is not open yet", "workspaceId", workspaceID, "sessionId", sessionID, "error", err)
	}
	return chat.StandIn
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
// reaches the slot. It returns the body to pass on, and an undo to call when the slot's agent refuses
// the call (the chat then keeps what it had). An error means the slot's record could not be written;
// the call must then not reach the slot at all.
func (m *slotManager) proxySessionTools(ctx context.Context, workspaceID, sessionID string, body []byte) ([]byte, func(), error) {
	unchanged := func() {}
	var fields map[string]json.RawMessage
	if json.Unmarshal(body, &fields) != nil || len(fields["mcpServers"]) == 0 {
		return body, unchanged, nil // the slot's agent answers for a body it cannot read
	}
	var raw []json.RawMessage
	var entries []acp.McpServerEntry
	if json.Unmarshal(fields["mcpServers"], &raw) != nil || json.Unmarshal(fields["mcpServers"], &entries) != nil || len(raw) != len(entries) {
		return body, unchanged, nil
	}
	index := -1
	for i, name := range acp.ResolveMcpServerNames(entries) {
		if name == acp.SamMcpServerName && strings.TrimSpace(entries[i].Token) != "" {
			index = i
		}
	}
	if index < 0 || !samtools.UsableEndpoint(entries[index].URL) {
		return body, unchanged, nil // nothing to keep, or an endpoint no listener forwards to (as on rented VMs)
	}
	defer m.lock(workspaceID)()
	var previous *SlotSamTools
	if slot := m.get(workspaceID); slot != nil {
		if chat, ok := slot.SamTools[sessionID]; ok {
			previous = &chat
		}
	}
	url, standIn, err := m.openSessionTools(ctx, workspaceID, sessionID, entries[index])
	undo := unchanged
	if err == nil && (previous == nil || previous.StandIn != standIn) {
		undo = func() { m.undoSessionTools(workspaceID, sessionID, standIn, previous) }
	}
	switch {
	case errors.Is(err, errNoSlotNetwork):
		return body, unchanged, nil
	case errors.Is(err, errRecordNotWritten):
		return nil, unchanged, err
	case err != nil:
		// Code in the slot can cause each of these (stop its container, take the port), so the chat
		// goes without SAM tools rather than with the token.
		slog.Error("machine: SAM tools withheld from a chat: its listener could not be opened safely",
			"workspaceId", workspaceID, "sessionId", sessionID, "error", err)
		raw = append(raw[:index:index], raw[index+1:]...)
	default:
		var entry map[string]json.RawMessage
		if err := json.Unmarshal(raw[index], &entry); err != nil {
			undo()
			return nil, unchanged, err
		}
		entry["url"], _ = json.Marshal(url)
		entry["token"], _ = json.Marshal(standIn)
		if raw[index], err = json.Marshal(entry); err != nil {
			undo()
			return nil, unchanged, err
		}
	}
	if fields["mcpServers"], err = json.Marshal(raw); err != nil {
		undo()
		return nil, unchanged, err
	}
	out, err := json.Marshal(fields)
	if err != nil {
		undo()
		return nil, unchanged, err
	}
	return out, undo, nil
}

// undoSessionTools puts back the chat's entry from before a delivery the slot's agent refused, unless
// another delivery has replaced it since.
func (m *slotManager) undoSessionTools(workspaceID, sessionID, standIn string, previous *SlotSamTools) {
	defer m.lock(workspaceID)()
	slot := m.get(workspaceID)
	if slot == nil || slot.SamTools[sessionID].StandIn != standIn {
		return
	}
	if previous == nil || previous.Stopped || previous.Port != slot.SamTools[sessionID].Port {
		m.dropSessionListener(workspaceID, sessionID) // the next check opens the previous one, if any
	}
	if err := m.change(workspaceID, func(s *Slot) {
		if previous == nil {
			delete(s.SamTools, sessionID)
		} else {
			s.SamTools[sessionID] = *previous
		}
	}); err != nil {
		slog.Error("machine: a refused delivery's SAM tools stay recorded", "workspaceId", workspaceID, "sessionId", sessionID, "error", err)
	}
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
	// A delivery of the same token again (SAM retrying a call whose answer it lost) keeps the
	// stand-in: the slot's agent may already hold it and answer the retry with the chat it made.
	if kept, ok := slot.SamTools[sessionID]; ok && kept.Endpoint == entry.URL && kept.Token == entry.Token && kept.StandIn != "" {
		standIn = kept.StandIn
	} else if standIn, err = m.samTools.newSecret(); err != nil {
		return "", "", err
	}
	proxy, err := m.sessionListener(workspaceID, sessionID, ns, slot.SamTools[sessionID].Port)
	if err != nil {
		return "", "", err
	}
	// The container may have started again while the listener opened: it would then sit in a
	// namespace nobody uses.
	if again, err := m.launcher.Namespace(ctx, workspaceID); err != nil || again.ID != ns.ID {
		m.dropSessionListener(workspaceID, sessionID)
		return "", "", fmt.Errorf("the slot's container changed while its listener opened: %v", err)
	}
	chat := SlotSamTools{Endpoint: entry.URL, Token: entry.Token, StandIn: standIn, Port: proxy.Port()}
	if err := m.change(workspaceID, func(s *Slot) {
		if s.SamTools == nil {
			s.SamTools = map[string]SlotSamTools{}
		}
		s.SamTools[sessionID] = chat
	}); err != nil {
		m.dropSessionListener(workspaceID, sessionID)
		return "", "", fmt.Errorf("%w: %v", errRecordNotWritten, err)
	}
	return proxy.URL(), standIn, nil
}

// sessionListener returns the chat's listener in ns, opening it at port (or any free port when that
// one is taken or none was recorded).
func (m *slotManager) sessionListener(workspaceID, sessionID string, ns samtools.ContainerNamespace, port int) (*samtools.Proxy, error) {
	l := m.samTools
	l.mu.Lock()
	defer l.mu.Unlock()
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
	upstream := m.samToolsUpstream(workspaceID, sessionID)
	proxy, err := samtools.OpenAt(l.config, ns, port, upstream)
	if err != nil && port != 0 {
		proxy, err = samtools.OpenAt(l.config, ns, 0, upstream)
	}
	if err != nil {
		return nil, err
	}
	open.proxies[sessionID] = proxy
	return proxy, nil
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

// samToolsByStandIn finds the chat whose stand-in this is, in the record of the slot that sent it
// only, compared in constant time.
func (s *Slot) samToolsByStandIn(standIn string) (string, SlotSamTools, bool) {
	var foundID string
	var found SlotSamTools
	for sessionID, chat := range s.SamTools {
		if chat.StandIn != "" && subtle.ConstantTimeCompare([]byte(chat.StandIn), []byte(standIn)) == 1 {
			foundID, found = sessionID, chat
		}
	}
	return foundID, found, foundID != ""
}

// keepRenewedToken stores a renewed token, unless the chat's token changed meanwhile (a new
// delivery or a rotation), whose token then stays.
func (m *slotManager) keepRenewedToken(workspaceID, sessionID, previous, renewed string) error {
	return m.change(workspaceID, func(s *Slot) {
		if chat, ok := s.SamTools[sessionID]; ok && chat.Token == previous {
			chat.Token = renewed
			s.SamTools[sessionID] = chat
		}
	})
}

// rotateSamTools swaps every chat's token of the workspace for one of its new callback generation,
// before the restart reaches the slot, whose agent then restarts the chats' agents.
func (m *slotManager) rotateSamTools(ctx context.Context, workspaceID, callbackToken string) {
	slot := m.get(workspaceID)
	if slot == nil || len(slot.SamTools) == 0 || strings.TrimSpace(callbackToken) == "" {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, samToolsRotationBudget)
	defer cancel()
	rotated := 0
	for sessionID, chat := range slot.SamTools {
		token, ok := m.samTools.rotator.Rotate(ctx, workspaceID, sessionID, callbackToken, chat.Token)
		if !ok {
			continue
		}
		if err := m.keepRenewedToken(workspaceID, sessionID, chat.Token, token); err != nil {
			slog.Error("machine: rotated SAM MCP token not recorded", "workspaceId", workspaceID, "sessionId", sessionID, "error", err)
			continue
		}
		rotated++
	}
	slog.Info("machine: rotated the SAM MCP tokens of a restarted workspace", "workspaceId", workspaceID,
		"rotated", rotated, "chats", len(slot.SamTools))
}

func cloneSamTools(chats map[string]SlotSamTools) map[string]SlotSamTools {
	if chats == nil {
		return nil
	}
	return maps.Clone(chats)
}

// renewSamToolsToken passes on a slot's MCP token renewal that names a stand-in: SAM gets the real
// token, and the slot gets its stand-in back in place of the renewed token, which stays here.
func (b *broker) renewSamToolsToken(w http.ResponseWriter, r *http.Request, slot *Slot, path string, renewal brokerRenewal) {
	sessionID, chat, ok := slot.samToolsByStandIn(renewal.McpToken)
	if !ok {
		slog.Warn("machine: renewal refused: stand-in unknown to this slot", "workspaceId", slot.WorkspaceID, "action", "rejected")
		reply(w, http.StatusUnauthorized, map[string]string{"error": "INVALID_TOKEN", "message": "unknown SAM MCP token"})
		return
	}
	renewal.McpToken = chat.Token
	body, _ := json.Marshal(renewal)
	status, header, answer, err := b.send(r, path, r.Header.Get("Authorization"), body)
	if err != nil {
		slog.Warn("machine: SAM tools renewal not answered", "workspaceId", slot.WorkspaceID, "error", err)
		reply(w, http.StatusBadGateway, map[string]string{"error": "SAM could not be reached"})
		return
	}
	var parsed map[string]json.RawMessage
	var renewed struct {
		Token string `json:"token"`
	}
	if status == http.StatusOK && json.Unmarshal(answer, &parsed) == nil && json.Unmarshal(answer, &renewed) == nil &&
		strings.TrimSpace(renewed.Token) != "" {
		if err := b.slots.keepRenewedToken(slot.WorkspaceID, sessionID, chat.Token, strings.TrimSpace(renewed.Token)); err != nil {
			slog.Error("machine: renewed SAM MCP token not recorded", "workspaceId", slot.WorkspaceID, "sessionId", sessionID, "error", err)
			reply(w, http.StatusBadGateway, map[string]string{"error": "renewal not recorded"})
			return
		}
		parsed["token"], _ = json.Marshal(chat.StandIn)
		answer, _ = json.Marshal(parsed)
	} else if strings.Contains(string(answer), chat.Token) {
		answer = []byte(`{"error":"unexpected answer"}`) // never hand a real token to the slot
		status = http.StatusBadGateway
	}
	w.Header().Set("Content-Type", header.Get("Content-Type"))
	w.WriteHeader(status)
	_, _ = w.Write(answer)
}
