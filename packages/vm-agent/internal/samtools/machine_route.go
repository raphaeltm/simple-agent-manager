package samtools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

// On a person's own machine the coding agent and the slot's agent run as one user, so the slot's agent
// cannot keep the workspace credential from it. The machine service, which runs as root, already keeps
// the chat's SAM tools listener and the workspace credential; it carries the chat's AI calls and Codex
// sign-in renewal on that listener as well. The slot's agent asks it for the route at every agent
// start, through the broker that answers its node-level calls (internal/machine/broker.go).

// MachineRoutePath is the broker path, below the slot's broker address, of that request.
const MachineRoutePath = "/ai-route"

// The uses a machine route carries, one per agent start.
const (
	MachineRouteModels       = "models"        // SAM's AI proxy: SAM pays for the model
	MachineRouteOwnKey       = "own-key"       // a person's own key at a custom address
	MachineRouteCodexRenewal = "codex-renewal" // a person's Codex subscription
)

// Reasons a machine service refuses a route, each naming one condition.
const (
	MachineRouteNotOffered  = "route_not_offered"   // this machine service does not carry AI routes
	MachineRouteBadRequest  = "bad_request"         // the request is not a route request
	MachineRouteChatNotOpen = "chat_tools_not_open" // the chat has no open SAM tools listener
	MachineRouteBaseRefused = "ai_base_refused"     // the AI address is not on SAM's API host
	MachineRouteChatChanged = "chat_tools_changed"  // the chat's SAM tools changed while the route was set up
)

// MachineRouteRequest asks the machine service to carry one chat's AI use on its listener.
type MachineRouteRequest struct {
	SessionID string `json:"sessionId"`
	Use       string `json:"use"`
	// Base is the AI proxy address SAM returned with the chat's AI key; empty for a renewal.
	Base string `json:"base,omitempty"`
}

// MachineRouteGrant is the machine service's answer: the agent's local address for the use, and for
// model calls the key the agent presents there. Neither is a SAM credential: SAM refuses both.
type MachineRouteGrant struct {
	URL string `json:"url"`
	Key string `json:"key,omitempty"`
}

// MachineRouteRefusal is a machine service's refusal of a route, with the one condition that caused it.
type MachineRouteRefusal struct {
	Status int
	Reason string
}

func (e *MachineRouteRefusal) Error() string {
	return fmt.Sprintf("the machine service refused the local route (%d %s)", e.Status, e.Reason)
}

// maxMachineRouteAnswer bounds the broker's answer, which is two short strings.
const maxMachineRouteAnswer = 16 << 10

// RequestMachineRoute asks the broker at brokerBase (the slot's NODE_CONTROL_PLANE_URL) for a route,
// presenting the slot's own secret. The error never contains the answer's key.
func RequestMachineRoute(ctx context.Context, client *http.Client, brokerBase, slotSecret string, req MachineRouteRequest) (MachineRouteGrant, error) {
	body, err := json.Marshal(req)
	if err != nil {
		return MachineRouteGrant{}, err
	}
	call, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(brokerBase, "/")+MachineRoutePath, bytes.NewReader(body))
	if err != nil {
		return MachineRouteGrant{}, err
	}
	call.Header.Set("Content-Type", "application/json")
	call.Header.Set("Authorization", "Bearer "+slotSecret)
	res, err := client.Do(call)
	if err != nil {
		return MachineRouteGrant{}, err
	}
	defer res.Body.Close()
	answer, err := io.ReadAll(io.LimitReader(res.Body, maxMachineRouteAnswer))
	if err != nil {
		return MachineRouteGrant{}, err
	}
	if res.StatusCode != http.StatusOK {
		var refused struct {
			Reason string `json:"reason"`
		}
		_ = json.Unmarshal(answer, &refused)
		return MachineRouteGrant{}, &MachineRouteRefusal{Status: res.StatusCode, Reason: refused.Reason}
	}
	var grant MachineRouteGrant
	if err := json.Unmarshal(answer, &grant); err != nil || grant.URL == "" || (req.Use != MachineRouteCodexRenewal && grant.Key == "") {
		return MachineRouteGrant{}, errors.New("the machine service's answer is not a route")
	}
	return grant, nil
}
