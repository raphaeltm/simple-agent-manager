package machine

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	pathpkg "path"
	"strings"

	"github.com/workspace/vm-agent/internal/samtools"
)

const (
	maxBrokerBody  = 4 << 20
	maxRenewalBody = 64 << 10
)

// broker answers the node-level calls of a slot's agent. The agent was written to hold the node
// token; here it holds a slot secret instead, and this allow-list decides what that is worth:
// nothing node-wide, and only the slot's own workspace and project.
type broker struct {
	cp    *controlPlane
	slots *slotManager
}

func bearer(r *http.Request) string {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		return ""
	}
	return strings.TrimSpace(token)
}

func (s *Slot) owns(secret string) bool {
	return secret != "" && subtle.ConstantTimeCompare([]byte(secret), []byte(s.Secret)) == 1
}

func (b *broker) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// /slots/{workspaceId}/api/...
	rest, ok := strings.CutPrefix(r.URL.Path, "/slots/")
	workspaceID, path, found := strings.Cut(rest, "/")
	slot := b.slots.get(workspaceID)
	if !ok || !found || slot == nil {
		reply(w, http.StatusNotFound, map[string]string{"error": "not found"})
		return
	}
	path = "/" + path
	// The checks below read this path and SAM reads it again, so it must mean one thing only.
	if path != pathpkg.Clean(path) || strings.ContainsAny(path, "%?#\\") {
		reply(w, http.StatusForbidden, map[string]string{"error": "not allowed from a workspace"})
		return
	}
	node := b.cp.nodePath()
	incidents := node + "/diagnostic-incidents/"

	workspace := "/api/workspaces/" + workspaceID
	if r.Method == http.MethodPost && (path == workspace+"/callback-token/renew" || path == workspace+"/mcp-token/renew") {
		b.renewWorkspaceToken(w, r, slot, path, path == workspace+"/mcp-token/renew")
		return
	}

	if !slot.owns(bearer(r)) {
		reply(w, http.StatusUnauthorized, map[string]string{"error": "slot secret required"})
		return
	}
	post := r.Method == http.MethodPost
	switch {
	case path == node+"/ready" || path == node+"/heartbeat":
		// The machine is one node: the supervisor reports for it.
		reply(w, http.StatusOK, map[string]string{"status": "running"})
	case post && path == samtools.MachineRoutePath:
		b.serveAIRoute(w, r, workspaceID)
	case r.Method == http.MethodGet && path == "/usage":
		used, err := b.slots.usage(r.Context(), workspaceID)
		if err != nil {
			reply(w, http.StatusServiceUnavailable, map[string]string{"error": "not measured"})
			return
		}
		reply(w, http.StatusOK, used)
	case post && slot.ProjectID != "" && path == "/api/projects/"+slot.ProjectID+"/node-acp-heartbeat",
		post && path == node+"/errors",
		(post || r.Method == http.MethodPut) && strings.HasPrefix(path, incidents):
		if body, ok := readBody(w, r, maxBrokerBody); ok {
			b.forward(w, r, path, "Bearer "+b.cp.token(), body)
		}
	default:
		reply(w, http.StatusForbidden, map[string]string{"error": "not allowed from a workspace"})
	}
}

// brokerRenewal is the body of a workspace token renewal.
type brokerRenewal struct {
	NodeID    string `json:"nodeId"`
	NodeToken string `json:"nodeToken"`
	McpToken  string `json:"mcpToken,omitempty"`
	// SlotSecretShielded tells SAM that the slot's secret has been kept from the chat since the
	// slot was created (Slot.SecretShielded). SAM renews an own machine's MCP token only with it,
	// and otherwise answers its designed "renewal unavailable" with the token's hard lifetime,
	// so the agent stops asking and records the hard stop. Only this broker sets it: the slot's
	// own value is replaced, and SAM also requires the node token, which only the broker holds.
	SlotSecretShielded bool `json:"slotSecretShielded,omitempty"`
}

// renewWorkspaceToken passes on a call that carries two credentials: the workspace's in the header,
// the node's in the body. The slot sends its secret as the second, and it stays here. The
// workspace's MCP token renewal also names the token to renew. A real token, which a chat started
// before this service kept SAM tools tokens still holds, passes through unchanged; a stand-in is
// swapped for the chat's real token (renewSamToolsToken).
func (b *broker) renewWorkspaceToken(w http.ResponseWriter, r *http.Request, slot *Slot, path string, mcpRenewal bool) {
	var renewal brokerRenewal
	body, ok := readBody(w, r, maxRenewalBody)
	if !ok {
		return
	}
	if json.Unmarshal(body, &renewal) != nil || !slot.owns(renewal.NodeToken) {
		reply(w, http.StatusUnauthorized, map[string]string{"error": "slot secret required"})
		return
	}
	renewal.NodeID, renewal.NodeToken = b.cp.id.NodeID, b.cp.token()
	renewal.SlotSecretShielded = mcpRenewal && slot.SecretShielded
	if mcpRenewal && strings.HasPrefix(renewal.McpToken, standInPrefix) {
		b.renewSamToolsToken(w, r, slot, path, renewal)
		return
	}
	body, _ = json.Marshal(renewal)
	if mcpRenewal {
		b.forward(w, r, path, r.Header.Get("Authorization"), body)
		return
	}
	status, header, answer, err := b.send(r, path, r.Header.Get("Authorization"), body)
	if err != nil {
		slog.Warn("machine: broker call not answered", "path", path, "error", err)
		reply(w, http.StatusBadGateway, map[string]string{"error": "SAM could not be reached"})
		return
	}
	if status == http.StatusOK {
		b.slots.keepRenewedWorkspaceToken(slot.WorkspaceID, bearer(r), answer)
	}
	w.Header().Set("Content-Type", header.Get("Content-Type"))
	w.WriteHeader(status)
	_, _ = w.Write(answer)
}

func readBody(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, bool) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if err != nil {
		reply(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "body too large"})
	}
	return body, err == nil
}

func (b *broker) forward(w http.ResponseWriter, r *http.Request, path, authorization string, body []byte) {
	status, header, answer, err := b.send(r, path, authorization, body)
	if err != nil {
		slog.Warn("machine: broker call not answered", "path", path, "error", err)
		reply(w, http.StatusBadGateway, map[string]string{"error": "SAM could not be reached"})
		return
	}
	w.Header().Set("Content-Type", header.Get("Content-Type"))
	w.WriteHeader(status)
	_, _ = w.Write(answer)
}

// send passes a slot's call on to SAM and returns SAM's answer. An answer longer than
// maxControlPlaneBytes is an error: the slot must not take a cut-off body for SAM's answer.
func (b *broker) send(r *http.Request, path, authorization string, body []byte) (int, http.Header, []byte, error) {
	req, err := http.NewRequestWithContext(r.Context(), r.Method, strings.TrimRight(b.cp.id.ControlPlaneURL, "/")+path, bytes.NewReader(body))
	if err != nil {
		return 0, nil, nil, err
	}
	for _, name := range []string{"Content-Type", "X-Content-SHA256"} {
		if value := r.Header.Get(name); value != "" {
			req.Header.Set(name, value)
		}
	}
	req.Header.Set("Authorization", authorization)
	resp, err := b.cp.http.Do(req)
	if err != nil {
		return 0, nil, nil, err
	}
	defer resp.Body.Close()
	answer, err := io.ReadAll(io.LimitReader(resp.Body, maxControlPlaneBytes+1))
	if err != nil {
		return 0, nil, nil, err
	}
	if len(answer) > maxControlPlaneBytes {
		return 0, nil, nil, errAnswerTooLong
	}
	return resp.StatusCode, resp.Header, answer, nil
}

var errAnswerTooLong = errors.New("SAM's answer is longer than a slot may receive")

func reply(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
