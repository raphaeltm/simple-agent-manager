package machine

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"io"
	"net/http"
	pathpkg "path"
	"strings"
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

// renewWorkspaceToken passes on a call that carries two credentials: the workspace's in the header,
// the node's in the body. The slot sends its secret as the second, and it stays here. The
// workspace's MCP token renewal also names the token to renew, which passes through unchanged.
func (b *broker) renewWorkspaceToken(w http.ResponseWriter, r *http.Request, slot *Slot, path string, mcpRenewal bool) {
	var renewal struct {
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
	body, _ = json.Marshal(renewal)
	b.forward(w, r, path, r.Header.Get("Authorization"), body)
}

func readBody(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, bool) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if err != nil {
		reply(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "body too large"})
	}
	return body, err == nil
}

func (b *broker) forward(w http.ResponseWriter, r *http.Request, path, authorization string, body []byte) {
	req, err := http.NewRequestWithContext(r.Context(), r.Method, strings.TrimRight(b.cp.id.ControlPlaneURL, "/")+path, bytes.NewReader(body))
	if err != nil {
		reply(w, http.StatusBadGateway, map[string]string{"error": "bad request"})
		return
	}
	for _, name := range []string{"Content-Type", "X-Content-SHA256"} {
		if value := r.Header.Get(name); value != "" {
			req.Header.Set(name, value)
		}
	}
	req.Header.Set("Authorization", authorization)
	resp, err := b.cp.http.Do(req)
	if err != nil {
		reply(w, http.StatusBadGateway, map[string]string{"error": "SAM could not be reached"})
		return
	}
	defer resp.Body.Close()
	w.Header().Set("Content-Type", resp.Header.Get("Content-Type"))
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, io.LimitReader(resp.Body, maxControlPlaneBytes))
}

func reply(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
