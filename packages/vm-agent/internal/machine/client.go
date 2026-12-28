package machine

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	controlPlaneTimeout  = 20 * time.Second
	maxControlPlaneBytes = 1 << 20
)

// controlPlane is the supervisor's connection to SAM. It alone holds the node token.
type controlPlane struct {
	layout Layout
	http   *http.Client

	mu sync.Mutex
	id *Identity
}

func newControlPlane(layout Layout, id *Identity) *controlPlane {
	return &controlPlane{layout: layout, id: id, http: &http.Client{Timeout: controlPlaneTimeout}}
}

func (c *controlPlane) nodePath() string { return "/api/nodes/" + url.PathEscape(c.id.NodeID) }

func (c *controlPlane) token() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.id.CallbackToken
}

func (c *controlPlane) adoptToken(token string) error {
	if token == "" {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if token == c.id.CallbackToken {
		return nil
	}
	c.id.CallbackToken = token
	return writeJSONFile(c.layout.Identity(), c.id)
}

type statusError struct {
	status int
	body   string
}

func (e *statusError) Error() string { return fmt.Sprintf("HTTP %d: %s", e.status, e.body) }

// post sends JSON and decodes a JSON reply. bearer is the credential for this one call.
func (c *controlPlane) post(ctx context.Context, path, bearer string, body, into any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.id.ControlPlaneURL, "/")+path, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	reply, _ := io.ReadAll(io.LimitReader(resp.Body, maxControlPlaneBytes))
	if resp.StatusCode/100 != 2 {
		return &statusError{resp.StatusCode, strings.TrimSpace(string(reply[:min(len(reply), 500)]))}
	}
	if into == nil {
		return nil
	}
	return json.Unmarshal(reply, into)
}

// wanted names the versions a machine of this installation runs. Empty means: no change.
type wanted struct {
	AgentRelease string    `json:"agentRelease"`
	Cloudflared  Connector `json:"cloudflared"`
	Kept         keptRules `json:"kept"`
	// ToolUpdate is set while an update that the machine's owner confirmed waits for it.
	ToolUpdate *requestedUpdate `json:"toolUpdate"`
}

// renew exchanges the machine key for a fresh node token. The key is the machine's lasting
// identity: the owner revokes it by removing the machine. It tells SAM which workspaces run here,
// which files of sleeping chats are kept, whether its owner locked it and, if known, the versions of
// their tools, and returns what SAM wants of this machine.
func (c *controlPlane) renew(ctx context.Context, kept []keptFiles, running []string, tools []toolReport, lock *lockReport) (wanted, error) {
	var reply struct {
		CallbackToken string `json:"callbackToken"`
		wanted
	}
	path := "/api/machines/" + url.PathEscape(c.id.NodeID) + "/token"
	body := map[string]any{"kept": kept, "running": running}
	if tools != nil {
		body["tools"] = tools
	}
	if lock != nil {
		body["lock"] = lock
	}
	if err := c.post(ctx, path, c.id.MachineKey, body, &reply); err != nil {
		return wanted{}, err
	}
	return reply.wanted, c.adoptToken(reply.CallbackToken)
}

func (c *controlPlane) adoptConnector(connector Connector) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.id.Cloudflared = connector
	return writeJSONFile(c.layout.Identity(), c.id)
}
