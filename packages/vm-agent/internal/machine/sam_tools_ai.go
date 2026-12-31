package machine

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	neturl "net/url"
	"strings"

	"github.com/workspace/vm-agent/internal/samtools"
)

// On a person's own machine the coding agent runs as the slot agent's user, so the slot agent cannot
// keep the workspace credential from it. This service, which runs as root, keeps that credential for
// the slot (Slot.CallbackToken) and carries a chat's AI calls and Codex sign-in renewal on the chat's
// SAM tools listener: the listener adds the credential, read from the slot's record at every request.
// The agent gets a local address and, for model calls, a key of its own chat that SAM refuses
// everywhere; its renewal address carries a path segment of its own chat instead, since Codex sends
// no header there.
//
// This service keeps its copy of the workspace credential in the slot's record (writeJSONFile:
// root-only). It is written when the slot is created (allocate), replaced when SAM restarts the
// workspace with a run that is not older than the one recorded (restartWorkspace in deletion.go), and
// replaced when the slot's agent hands over a newer one it has taken on, a renewal or the credential a
// checkpoint delivery carries (keepHandedOverWorkspaceToken in workspace_token.go), and removed with
// the slot's record. The slot's agent also keeps the credential,
// in the slot's state database (<slot>/state/state.db), encrypted with a key derived from the slot's
// secret (openServerPersistence in internal/server).

// SlotAIRoute is one chat's local AI route as this service keeps it. Key and RefreshPath stay the
// chat's for as long as it is recorded; Base and Renews say what the chat's current agent uses.
type SlotAIRoute struct {
	// Key is what the chat's agent presents for model calls (Bearer or x-api-key).
	Key string `json:"key,omitempty"`
	// RefreshPath is the last segment of the chat's Codex renewal address.
	RefreshPath string `json:"refreshPath,omitempty"`
	// Base is SAM's AI proxy address the agent's model calls go to; empty when it makes none.
	Base string `json:"base,omitempty"`
	// Renews: the agent renews a Codex sign-in through SAM.
	Renews bool `json:"renews,omitempty"`
}

const (
	// aiKeyPrefix and the SAM tools stand-in's prefix differ, so neither is mistaken for the other.
	aiKeyPrefix = "sam-slot-ai."
	// codexRefreshUpstreamPath is SAM's Codex renewal endpoint, on the host that serves the chat's
	// SAM tools.
	codexRefreshUpstreamPath = "/api/auth/codex-refresh"
	maxAIRouteBody           = 16 << 10
)

// Why a call on a chat's AI route was refused. Each is reported once per chat, with its own reason.
var (
	errNoAIKey          = errors.New("the request presents no key for this chat's AI route")
	errWrongAIKey       = errors.New("the request's key is not this chat's AI key")
	errNoRenewalPath    = errors.New("the renewal call names no chat")
	errWrongRenewalPath = errors.New("the renewal call names another chat")
)

// offersAIRoute: this machine's slots get the route when its launcher carries it (CarriesAIRoute), on
// a Mac and in an own Linux machine's slot containers alike. Who may reach the listener is a separate
// question (SamToolsNeedsStandIn), and does not decide this.
func (m *slotManager) offersAIRoute() bool {
	return m.launcher.CarriesAIRoute()
}

// aiRouteFlag is the value of config.EnvSlotAIRoute for the slots' agents.
func (m *slotManager) aiRouteFlag() string {
	if m.offersAIRoute() {
		return "1"
	}
	return "0"
}

func newAISecret(prefix string) (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return prefix + base64.RawURLEncoding.EncodeToString(raw), nil
}

// withAIRoute adds the AI route to a chat's listener where this machine offers it.
func (m *slotManager) withAIRoute(chat samToolsChat, workspaceID, sessionID string) samToolsChat {
	if !m.offersAIRoute() {
		return chat
	}
	chat.ai = m.aiRouteUpstream(workspaceID, sessionID, false)
	chat.codexRefresh = m.aiRouteUpstream(workspaceID, sessionID, true)
	chat.aiAdmit = m.aiCaller(workspaceID, sessionID)
	return chat
}

// aiRouteUpstream reads the chat's route and the slot's workspace credential at every request, so a
// renewed or replaced credential is used from the next request on.
func (m *slotManager) aiRouteUpstream(workspaceID, sessionID string, renewal bool) samtools.Upstream {
	return func() (string, string, bool) {
		endpoint, token, ok := m.aiRouteTarget(workspaceID, sessionID, renewal)
		if ok {
			m.noteExpiredWorkspaceToken(workspaceID, token)
		}
		return endpoint, token, ok
	}
}

// aiRouteTarget is one request's upstream address and workspace credential for a chat's AI route.
func (m *slotManager) aiRouteTarget(workspaceID, sessionID string, renewal bool) (string, string, bool) {
	if m.samTools.unguarded.Load() {
		return "", "", false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	slot := m.slots[workspaceID]
	if slot == nil || slot.Deleting || slot.CallbackToken == "" {
		return "", "", false
	}
	chat, ok := slot.SamTools[sessionID]
	if !ok || chat.Stopped {
		return "", "", false
	}
	if renewal {
		target, err := codexRefreshTarget(chat.Endpoint)
		return target, slot.CallbackToken, err == nil && chat.AIRoute.Renews
	}
	// Checked again here: SAM may since have delivered the chat's tools from another host.
	return chat.AIRoute.Base, slot.CallbackToken, chat.AIRoute.Base != "" && sameHost(chat.AIRoute.Base, chat.Endpoint)
}

// codexRefreshTarget is SAM's Codex renewal endpoint on the host that serves the chat's SAM tools.
func codexRefreshTarget(endpoint string) (string, error) {
	parsed, err := neturl.Parse(endpoint)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" {
		return "", errors.New("the chat's SAM tools address is not an https URL")
	}
	return (&neturl.URL{Scheme: "https", Host: parsed.Host, Path: codexRefreshUpstreamPath}).String(), nil
}

// sameHost: base is an https address with no credentials, query or fragment, on the host of endpoint,
// below /ai/.
func sameHost(base, endpoint string) bool {
	b, err := neturl.Parse(base)
	if err != nil {
		return false
	}
	e, err := neturl.Parse(endpoint)
	if err != nil || e.Host == "" {
		return false
	}
	return b.Scheme == "https" && b.User == nil && b.RawQuery == "" && b.Fragment == "" &&
		strings.HasPrefix(b.Path, "/ai/") && strings.EqualFold(b.Host, e.Host)
}

// aiCaller admits an AI call only when every key it presents (Bearer, x-api-key, api-key) is the
// chat's AI key, and a renewal only at the chat's own path segment, compared in constant time with
// what is recorded for the chat at this moment.
func (m *slotManager) aiCaller(workspaceID, sessionID string) func(*http.Request) error {
	return func(r *http.Request) error {
		err := m.checkAICaller(workspaceID, sessionID, r)
		if err != nil {
			reason := "sam_tools_ai_wrong_key:"
			switch {
			case errors.Is(err, errNoAIKey):
				reason = "sam_tools_ai_no_key:"
			case errors.Is(err, errNoRenewalPath):
				reason = "sam_tools_ai_no_renewal_path:"
			case errors.Is(err, errWrongRenewalPath):
				reason = "sam_tools_ai_wrong_renewal_path:"
			}
			m.reportSamTools(workspaceID, reason+sessionID, "SAM's local AI route refused a call to a chat's listener: "+err.Error())
		}
		return err
	}
}

func (m *slotManager) checkAICaller(workspaceID, sessionID string, r *http.Request) error {
	m.mu.Lock()
	var route SlotAIRoute
	if slot := m.slots[workspaceID]; slot != nil {
		route = slot.SamTools[sessionID].AIRoute
	}
	m.mu.Unlock()
	if r.URL.Path == samtools.CodexRefreshPath || strings.HasPrefix(r.URL.Path, samtools.CodexRefreshPath+"/") {
		segment, _ := strings.CutPrefix(r.URL.Path, samtools.CodexRefreshPath+"/")
		if segment == "" || segment == r.URL.Path {
			return errNoRenewalPath
		}
		if !secretMatches(route.RefreshPath, segment) {
			return errWrongRenewalPath
		}
		return nil
	}
	presented := presentedAIKeys(r.Header)
	if len(presented) == 0 {
		return errNoAIKey
	}
	for _, key := range presented {
		if !secretMatches(route.Key, key) {
			return errWrongAIKey
		}
	}
	return nil
}

// presentedAIKeys are the keys a call presents, in every header an AI client sends one in. An
// Authorization header that is not a Bearer value presents an empty key, which matches nothing.
func presentedAIKeys(header http.Header) []string {
	var keys []string
	for _, value := range header.Values("Authorization") {
		scheme, key, _ := strings.Cut(value, " ")
		if !strings.EqualFold(scheme, "Bearer") {
			key = ""
		}
		keys = append(keys, strings.TrimSpace(key))
	}
	for _, name := range []string{"X-Api-Key", "Api-Key"} {
		keys = append(keys, header.Values(name)...)
	}
	return keys
}

func secretMatches(want, presented string) bool {
	return want != "" && subtle.ConstantTimeCompare([]byte(want), []byte(presented)) == 1
}

// serveAIRoute answers a slot agent's request for a chat's route (samtools.RequestMachineRoute). The
// caller checked the slot's secret.
func (b *broker) serveAIRoute(w http.ResponseWriter, r *http.Request, workspaceID string) {
	m := b.slots
	if !m.offersAIRoute() {
		reply(w, http.StatusNotFound, map[string]string{"reason": samtools.MachineRouteNotOffered})
		return
	}
	body, ok := readBody(w, r, maxAIRouteBody)
	if !ok {
		return
	}
	var req samtools.MachineRouteRequest
	known := map[string]bool{samtools.MachineRouteModels: true, samtools.MachineRouteOwnKey: true, samtools.MachineRouteCodexRenewal: true}
	if json.Unmarshal(body, &req) != nil || req.SessionID == "" || !known[req.Use] ||
		(req.Use == samtools.MachineRouteCodexRenewal) != (req.Base == "") {
		reply(w, http.StatusBadRequest, map[string]string{"reason": samtools.MachineRouteBadRequest})
		return
	}
	grant, status, reason := m.grantAIRoute(workspaceID, req)
	if status != http.StatusOK {
		m.reportSamTools(workspaceID, "sam_tools_ai_route_"+reason+":"+req.SessionID, "SAM's local AI route was not given to a chat: "+reason)
		reply(w, status, map[string]string{"reason": reason})
		return
	}
	reply(w, http.StatusOK, grant)
}

// aiRouteBeforeRecord runs between a grant's checks and its record; tests hold a grant there.
var aiRouteBeforeRecord = func() {}

// grantAIRoute records the chat's route for its current agent and returns the agent's address and key.
// The chat's key and renewal segment are read and, the first time, stored in one step under the
// record's lock, so two requests for the same chat (two grants, or a grant and a redelivery of the
// chat's tools) end with one key that both agents hold.
func (m *slotManager) grantAIRoute(workspaceID string, req samtools.MachineRouteRequest) (samtools.MachineRouteGrant, int, string) {
	slot := m.get(workspaceID)
	if slot == nil || slot.Deleting {
		return samtools.MachineRouteGrant{}, http.StatusConflict, samtools.MachineRouteChatNotOpen
	}
	chat, recorded := slot.SamTools[req.SessionID]
	proxy := m.chatListener(workspaceID, req.SessionID)
	if !recorded || chat.Stopped || proxy == nil {
		return samtools.MachineRouteGrant{}, http.StatusConflict, samtools.MachineRouteChatNotOpen
	}
	renewal := req.Use == samtools.MachineRouteCodexRenewal
	grant := samtools.MachineRouteGrant{}
	var err error
	if renewal {
		if _, err := codexRefreshTarget(chat.Endpoint); err != nil {
			return samtools.MachineRouteGrant{}, http.StatusConflict, samtools.MachineRouteBaseRefused
		}
	} else if !sameHost(req.Base, chat.Endpoint) {
		return samtools.MachineRouteGrant{}, http.StatusConflict, samtools.MachineRouteBaseRefused
	} else if grant.URL, err = proxy.AIBaseURL(req.Base); err != nil {
		return samtools.MachineRouteGrant{}, http.StatusConflict, samtools.MachineRouteBaseRefused
	}
	// Made before the lock is taken; used only when the chat has none yet.
	newKey, keyErr := newAISecret(aiKeyPrefix)
	newPath, pathErr := newAISecret("")
	aiRouteBeforeRecord()
	var route SlotAIRoute
	written, unavailable := false, false
	if err := m.change(workspaceID, func(s *Slot) {
		current, ok := s.SamTools[req.SessionID]
		if s.Deleting || !ok || current.Stopped || current.Endpoint != chat.Endpoint {
			return
		}
		route = current.AIRoute
		if route.Key == "" {
			route.Key = newKey
		}
		if route.RefreshPath == "" {
			route.RefreshPath = newPath
		}
		if (route.Key == newKey && keyErr != nil) || (route.RefreshPath == newPath && pathErr != nil) {
			unavailable = true
			return
		}
		if renewal {
			route.Base, route.Renews = "", true
		} else {
			route.Base, route.Renews = req.Base, false
		}
		current.AIRoute = route
		s.SamTools[req.SessionID] = current
		written = true
	}); err != nil {
		return samtools.MachineRouteGrant{}, http.StatusServiceUnavailable, "record_not_written"
	}
	switch {
	case unavailable:
		return samtools.MachineRouteGrant{}, http.StatusServiceUnavailable, "secret_unavailable"
	case !written:
		return samtools.MachineRouteGrant{}, http.StatusConflict, samtools.MachineRouteChatChanged
	case renewal:
		grant.URL = proxy.CodexRefreshURLAt(route.RefreshPath)
	default:
		grant.Key = route.Key
	}
	return grant, http.StatusOK, ""
}

// chatListener is the chat's open listener, or nil.
func (m *slotManager) chatListener(workspaceID, sessionID string) *samtools.Proxy {
	l := m.samTools
	l.mu.Lock()
	defer l.mu.Unlock()
	if open := l.slots[workspaceID]; open != nil {
		return open.proxies[sessionID]
	}
	return nil
}
