package samtools

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
)

// On a person's own machine the machine service keeps its own copy of the workspace credential for
// the chats' AI route (internal/machine/sam_tools_ai.go). SAM delivers new workspace credentials to
// the slot's agent: renewals, and the one each checkpoint delivery carries. The slot's agent hands
// every credential it takes on to the machine service, through the broker, so the AI route never
// presents a credential the agent has already replaced.

// MachineWorkspaceTokenPath is the broker path, below the slot's broker address, of that hand-over.
const MachineWorkspaceTokenPath = "/workspace-token"

// Reasons a machine service refuses a handed-over workspace credential, each naming one condition.
const (
	MachineTokenBadRequest = "bad_request"        // the request is not a hand-over
	MachineTokenNotSigned  = "token_not_verified" // SAM's signature, audience or workspace claim does not check out
	// MachineTokenNotCheckable: the machine service could not read SAM's signing key to check the
	// credential (keys unreachable, or a key it has not fetched yet). Nothing was decided: try again.
	MachineTokenNotCheckable = "token_not_checkable"
	MachineTokenNotNewer     = "token_not_newer"     // the kept credential expires as late or later
	MachineTokenOtherRun     = "token_other_run"     // the credential belongs to a run the machine no longer keeps
	MachineTokenNotKept      = "token_not_recorded"  // the machine service could not write the slot's record
	MachineTokenNoSlot       = "workspace_not_found" // the machine service keeps no slot for this workspace
)

// MachineTokenHandOver is the body of a hand-over.
type MachineTokenHandOver struct {
	Token string `json:"token"`
}

// MachineTokenRefusal is a machine service's refusal of a handed-over credential.
type MachineTokenRefusal struct {
	Status int
	Reason string
}

func (e *MachineTokenRefusal) Error() string {
	return fmt.Sprintf("the machine service refused the workspace credential (%d %s)", e.Status, e.Reason)
}

// Final reports whether handing the same credential over again cannot change the answer. A 5xx
// (MachineTokenNotCheckable, a record that could not be written) and transport errors are not final.
func (e *MachineTokenRefusal) Final() bool {
	switch e.Status {
	case http.StatusBadRequest, http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound,
		http.StatusConflict, http.StatusRequestEntityTooLarge:
		return true
	}
	return false
}

// HandOverWorkspaceToken hands token to the broker at brokerBase (the slot's NODE_CONTROL_PLANE_URL),
// presenting the slot's own secret. No error contains the token.
func HandOverWorkspaceToken(ctx context.Context, client *http.Client, brokerBase, slotSecret, token string) error {
	body, err := json.Marshal(MachineTokenHandOver{Token: token})
	if err != nil {
		return err
	}
	call, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(brokerBase, "/")+MachineWorkspaceTokenPath, bytes.NewReader(body))
	if err != nil {
		return err
	}
	call.Header.Set("Content-Type", "application/json")
	call.Header.Set("Authorization", "Bearer "+slotSecret)
	res, err := client.Do(call)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	answer, _ := io.ReadAll(io.LimitReader(res.Body, maxMachineRouteAnswer))
	if res.StatusCode == http.StatusOK {
		return nil
	}
	var refused struct {
		Reason string `json:"reason"`
	}
	_ = json.Unmarshal(answer, &refused)
	return &MachineTokenRefusal{Status: res.StatusCode, Reason: refused.Reason}
}
