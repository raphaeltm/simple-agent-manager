package machine

import "time"

// Slot is one workspace on this machine.
type Slot struct {
	WorkspaceID string    `json:"workspaceId"`
	ProjectID   string    `json:"projectId"`
	Repository  string    `json:"repository"`
	Branch      string    `json:"branch"`
	Secret      string    `json:"secret"`
	CreatedAt   time.Time `json:"createdAt"`
	// CallbackToken is the workspace's own credential, for reporting that it could not start and for
	// the chats' local AI route (sam_tools_ai.go, which says how a renewed token replaces it).
	CallbackToken string `json:"callbackToken"`
	// HandedOver is set once the slot's agent has SAM's create call and reports for itself.
	HandedOver bool `json:"handedOver,omitempty"`
	// Failure is why the workspace never started. SAM is told, and then the slot is removed.
	Failure string `json:"failure,omitempty"`
	// Deleting is set before anything is removed, so a crash cannot bring a deleted slot back.
	Deleting bool `json:"deleting,omitempty"`
	// KeepFiles is set with Deleting when SAM only puts the chat to sleep.
	KeepFiles bool `json:"keepFiles,omitempty"`
	// KeptAt is set once the workspace is gone and only its files are left, for the chat to go on with.
	KeptAt time.Time `json:"keptAt,omitzero"`
	// KeptBytes is how much disk those take, once that was counted.
	KeptBytes int64 `json:"keptBytes,omitempty"`
	// Continues is the workspace whose kept files this one took over. If SAM deletes this one, it did
	// not become the chat's workspace, and the files go back.
	Continues string `json:"continues,omitempty"`
	// HasFiles is set when it did: its agent then needs no download.
	HasFiles bool `json:"hasFiles,omitempty"`
	// Generation is the newest run of the workspace SAM restarted. A deletion meant for an older one
	// must not take this one's files.
	Generation string `json:"generation,omitempty"`
	// SecretShielded says the slot secret has been kept from the chat's processes since the slot was
	// created: allocate sets it when the launcher shields the secret (launcher.ShieldsSecret), and a
	// start by this agent without that protection clears it for good. An agent from before this field
	// does not clear it (tasks/backlog/2026-12-27-own-machine-shield-record-across-downgrade.md). It is never set later, because the secret
	// lives as long as the slot and an earlier agent's start did not shield it; a record written before
	// this field existed therefore stays without it until a new slot replaces it.
	SecretShielded bool `json:"secretShielded,omitempty"`
	// SamTools holds, by chat, the SAM tools this service keeps for the slot (sam_tools.go): the real
	// endpoint and token, the stand-in the slot holds instead, and the port of the chat's listener
	// inside the slot's network. Absent (a record from an earlier service, or a chat delivered before
	// it) means the chat holds its token itself, as before.
	SamTools map[string]SlotSamTools `json:"samTools,omitempty"`
	// LocalSamTools: the slot's agent was started by this service from its own binary (start), so it
	// takes SAM tools at a local address with a stand-in. A slot whose agent an earlier service
	// started, still running after an update, keeps the direct configuration until its next start.
	// An earlier service does not know the field and drops it when it writes the record.
	LocalSamTools bool `json:"localSamTools,omitempty"`
	// CallerCheckReady: the slot's agent hands the stand-in on to its coding agent (proxySessionTools).
	CallerCheckReady bool `json:"callerCheckReady,omitempty"`
}

// createRequest is the part of SAM's create call the supervisor needs. The whole call goes to the
// slot's agent unchanged.
type createRequest struct {
	WorkspaceID   string `json:"workspaceId"`
	ProjectID     string `json:"projectId"`
	Repository    string `json:"repository"`
	Branch        string `json:"branch"`
	CallbackToken string `json:"callbackToken"`
	// Continues is the workspace this chat had before it slept.
	Continues string `json:"continuesWorkspaceId"`
}

// asleep reports that only files are left of the workspace.
func (s *Slot) asleep() bool { return !s.KeptAt.IsZero() && !s.Deleting }
