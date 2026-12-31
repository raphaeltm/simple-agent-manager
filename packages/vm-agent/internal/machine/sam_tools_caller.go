package machine

import (
	"crypto/subtle"
	"errors"
	"net/http"
	"strings"

	"github.com/workspace/vm-agent/internal/samtools"
)

// A chat's listener on a Mac sits on the machine's loopback, which every account's processes can
// reach. The packet filter keeps the listener's port to the chat's account; the chat's stand-in,
// which only the chat's own agent was given, is checked as well, so a request that reaches the
// listener some other way is still not served. The stand-in is no SAM credential: SAM refuses it.

// Why a call to a chat's listener was refused. Each is reported once per chat, with its own reason.
var (
	errNoStandIn    = errors.New("the request presents no stand-in")
	errWrongStandIn = errors.New("the request's stand-in is not this chat's")
)

// samToolsChat is what one chat's listener needs: where it forwards, and whom it admits (nil:
// whatever reaches the listener, where a namespace decides that). ai, codexRefresh and aiAdmit are
// the chat's AI route, where this machine offers it (sam_tools_ai.go).
type samToolsChat struct {
	upstream     samtools.Upstream
	admit        func(*http.Request) error
	ai           samtools.Upstream
	codexRefresh samtools.Upstream
	aiAdmit      func(*http.Request) error
}

func (m *slotManager) samToolsChat(workspaceID, sessionID string) samToolsChat {
	chat := samToolsChat{upstream: m.samToolsUpstream(workspaceID, sessionID)}
	if m.launcher.SamToolsNeedsStandIn() {
		chat.admit = m.samToolsCaller(workspaceID, sessionID)
	}
	return m.withAIRoute(chat, workspaceID, sessionID)
}

// openChat opens a listener for chat with cfg, the shared configuration or one with a borrowed port.
func (l *samToolsListeners) openChat(cfg samtools.Config, ns samtools.ContainerNamespace, port int, chat samToolsChat) (*samtools.Proxy, error) {
	cfg.Admit, cfg.AI, cfg.CodexRefresh, cfg.AIAdmit = chat.admit, chat.ai, chat.codexRefresh, chat.aiAdmit
	return l.open(cfg, ns, port, chat.upstream)
}

// samToolsCaller admits a request only when it presents the chat's stand-in as its bearer value,
// compared in constant time with the one recorded for the chat at this moment.
func (m *slotManager) samToolsCaller(workspaceID, sessionID string) func(*http.Request) error {
	return func(r *http.Request) error {
		err := m.checkStandIn(workspaceID, sessionID, r.Header.Get("Authorization"))
		switch {
		case errors.Is(err, errNoStandIn):
			m.reportSamTools(workspaceID, "sam_tools_caller_no_stand_in:"+sessionID,
				"SAM tools refused a call to a chat's listener: "+err.Error())
		case errors.Is(err, errWrongStandIn):
			m.reportSamTools(workspaceID, "sam_tools_caller_wrong_stand_in:"+sessionID,
				"SAM tools refused a call to a chat's listener: "+err.Error())
		}
		return err
	}
}

func (m *slotManager) checkStandIn(workspaceID, sessionID, authorization string) error {
	scheme, presented, found := strings.Cut(authorization, " ")
	if !found || !strings.EqualFold(scheme, "Bearer") || presented == "" {
		return errNoStandIn
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	slot := m.slots[workspaceID]
	if slot == nil {
		return errWrongStandIn
	}
	want := slot.SamTools[sessionID].StandIn
	if want == "" || subtle.ConstantTimeCompare([]byte(want), []byte(presented)) != 1 {
		return errWrongStandIn
	}
	return nil
}
