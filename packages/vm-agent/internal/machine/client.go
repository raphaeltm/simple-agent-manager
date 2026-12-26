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

// renew exchanges the machine key for a fresh node token. The key is the machine's lasting
// identity: the owner revokes it by removing the machine. It returns the agent release SAM wants.
func (c *controlPlane) renew(ctx context.Context) (string, error) {
	var reply struct {
		CallbackToken string `json:"callbackToken"`
		AgentRelease  string `json:"agentRelease"`
	}
	path := "/api/machines/" + url.PathEscape(c.id.NodeID) + "/token"
	if err := c.post(ctx, path, c.id.MachineKey, struct{}{}, &reply); err != nil {
		return "", err
	}
	return reply.AgentRelease, c.adoptToken(reply.CallbackToken)
}
