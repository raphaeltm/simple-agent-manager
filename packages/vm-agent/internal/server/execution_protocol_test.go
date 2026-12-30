package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/persistence"
)

func TestLegacyPromptRequestRemainsCompatibleWithoutDeliveryFields(t *testing.T) {
	var request sendPromptRequest
	if err := json.Unmarshal([]byte(`{"prompt":"hello","messageId":"message-1"}`), &request); err != nil {
		t.Fatal(err)
	}
	if request.Prompt != "hello" || request.MessageID != "message-1" {
		t.Fatalf("legacy request changed: %+v", request)
	}
	if request.ProtocolVersion != 0 || request.DeliveryID != "" {
		t.Fatalf("legacy request unexpectedly enabled versioned delivery: %+v", request)
	}
}

func TestAgentStartDeliveryFingerprintFencesInteractionContractChanges(t *testing.T) {
	disabled := acp.AcpInteractionRuntimeConfig{ProtocolVersion: 1}
	enabled := disabled
	enabled.Enabled = true
	if agentStartDeliveryFingerprint(1, "message", "prompt", "instructions", disabled) ==
		agentStartDeliveryFingerprint(1, "message", "prompt", "instructions", enabled) {
		t.Fatal("ACP interaction contract change did not change delivery fingerprint")
	}
}

func TestStartAgentSessionDuplicateDoesNotMutateInteractionContract(t *testing.T) {
	s, _ := newRestoreRetryTestServer(t)
	validator, privateKey := newWorkspaceCreateJWTValidator(t, "node-test")
	s.jwtValidator = validator
	s.executionRuntimeID = "runtime-1"
	host := acp.NewSessionHost(acp.SessionHostConfig{})
	t.Cleanup(host.Stop)
	s.sessionHosts["ws:session"] = host

	interactionConfig := acp.AcpInteractionRuntimeConfig{
		Enabled: true, ProtocolVersion: 1,
		PermissionDeadlineMs: 1_000, MaxDeadlineMs: 2_000, DeadlineMarginMs: 100,
		RequestMaxBytes: 32 * 1024, OptionsMaxCount: 16, OptionIDMaxChars: 128,
		OptionNameMaxChars: 200, ReceiptLimit: 16, ResponseMaxBytes: 64 * 1024,
		SettleRetryDelaysMs: []int{10}, SettleRetrySteadyMs: 100,
	}
	hash := agentStartDeliveryFingerprint(1, "message-1", "prompt", "", interactionConfig)
	if _, _, conflict, err := s.store.AcceptPromptDelivery("ws", "session", "delivery-1", 1, hash); err != nil || conflict {
		t.Fatalf("seed prompt delivery: conflict=%v err=%v", conflict, err)
	}
	if _, claimed, err := s.store.ClaimPromptDelivery("ws", "session", "delivery-1", s.executionRuntimeID); err != nil || !claimed {
		t.Fatalf("claim prompt delivery: claimed=%v err=%v", claimed, err)
	}

	body, err := json.Marshal(map[string]any{
		"protocolVersion": 1,
		"deliveryId":      "delivery-1",
		"messageId":       "message-1",
		"agentType":       "claude-code",
		"initialPrompt":   "prompt",
		"acpInteractions": interactionConfig,
	})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/workspaces/ws/agent-sessions/session/start", strings.NewReader(string(body)))
	req.SetPathValue("workspaceId", "ws")
	req.SetPathValue("sessionId", "session")
	req.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(t, privateKey, "node-test", "ws"))
	req.Header.Set("X-SAM-Node-Id", "node-test")
	req.Header.Set("X-SAM-Workspace-Id", "ws")
	rec := httptest.NewRecorder()
	s.handleStartAgentSession(rec, req)

	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"status":"duplicate"`) {
		t.Fatalf("duplicate response = %d %s", rec.Code, rec.Body.String())
	}
	if host.AcpInteractionBridgeEnabled() {
		t.Fatal("duplicate delivery mutated the live SessionHost interaction contract")
	}
}

func TestExecutionProtocolRoutesRequireNodeManagementBearerToken(t *testing.T) {
	s := newContractTestServer()
	tests := []struct {
		name    string
		method  string
		target  string
		handler http.HandlerFunc
	}{
		{name: "capabilities", method: http.MethodGet, target: "/workspaces/ws-existing/agent-capabilities", handler: s.handleAgentCapabilities},
		{name: "receipt", method: http.MethodGet, target: "/workspaces/ws-existing/agent-sessions/session/prompt-receipts/delivery", handler: s.handleGetPromptReceipt},
		{name: "steer", method: http.MethodPost, target: "/workspaces/ws-existing/agent-sessions/session/steer", handler: s.handleSteerPrompt},
		{name: "steer receipt", method: http.MethodGet, target: "/workspaces/ws-existing/agent-sessions/session/steer-receipts/delivery", handler: s.handleGetSteerReceipt},
		{name: "interaction answer", method: http.MethodPost, target: "/workspaces/ws-existing/agent-sessions/session/interactions/11111111-1111-4111-8111-111111111111/answer", handler: s.handleAcpInteractionAnswer},
		{name: "rollover submit", method: http.MethodPost, target: "/workspaces/ws-existing/agent-sessions/session/checkpoint-rollovers", handler: s.handleCheckpointRollover},
		{name: "rollover lookup", method: http.MethodGet, target: "/workspaces/ws-existing/agent-sessions/session/checkpoint-rollovers/op", handler: s.handleGetCheckpointRollover},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.target, nil)
			req.SetPathValue("workspaceId", "ws-existing")
			req.SetPathValue("sessionId", "session")
			req.SetPathValue("deliveryId", "delivery")
			req.SetPathValue("operationId", "op")
			req.SetPathValue("interactionId", "11111111-1111-4111-8111-111111111111")
			rec := httptest.NewRecorder()
			tc.handler(rec, req)
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("status = %d, want 401", rec.Code)
			}
		})
	}
}

func TestAcpInteractionAnswerEndpointReturnsNoWaiterForDormantRuntime(t *testing.T) {
	validator, privateKey := newWorkspaceCreateJWTValidator(t, "node-1")
	s := newContractTestServer()
	s.config.NodeID = "node-1"
	s.jwtValidator = validator
	s.executionRuntimeID = "runtime-vm-01"
	s.sessionHosts["ws-existing:session"] = acp.NewSessionHost(acp.SessionHostConfig{})
	token := signWorkspaceCreateNodeToken(t, privateKey, "node-1", "ws-existing")

	body := `{"protocolVersion":1,"interactionId":"11111111-1111-4111-8111-111111111111","generation":"22222222-2222-4222-8222-222222222222","runtimeIdentity":"runtime-vm-01","decision":{"kind":"selected_option","optionId":"allow","answerHash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}`
	req := httptest.NewRequest(http.MethodPost, "/workspaces/ws-existing/agent-sessions/session/interactions/11111111-1111-4111-8111-111111111111/answer", strings.NewReader(body))
	req.SetPathValue("workspaceId", "ws-existing")
	req.SetPathValue("sessionId", "session")
	req.SetPathValue("interactionId", "11111111-1111-4111-8111-111111111111")
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-SAM-Node-Id", "node-1")
	req.Header.Set("X-SAM-Workspace-Id", "ws-existing")

	rec := httptest.NewRecorder()
	s.handleAcpInteractionAnswer(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d body=%s", rec.Code, rec.Body.String())
	}
	var response acpInteractionAnswerResponse
	if err := json.NewDecoder(rec.Body).Decode(&response); err != nil {
		t.Fatal(err)
	}
	if response.Status != "no_waiter" || response.RuntimeIdentity != "runtime-vm-01" {
		t.Fatalf("response = %+v", response)
	}
}

func TestAcpInteractionAnswerEndpointRejectsWrongWorkspaceJWT(t *testing.T) {
	validator, privateKey := newWorkspaceCreateJWTValidator(t, "node-1")
	s := newContractTestServer()
	s.config.NodeID = "node-1"
	s.jwtValidator = validator
	s.executionRuntimeID = "runtime-vm-01"
	token := signWorkspaceCreateNodeToken(t, privateKey, "node-1", "ws-other")
	body := `{"protocolVersion":1,"interactionId":"11111111-1111-4111-8111-111111111111","generation":"22222222-2222-4222-8222-222222222222","runtimeIdentity":"runtime-vm-01","decision":{"kind":"selected_option","optionId":"allow","answerHash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}`
	req := httptest.NewRequest(http.MethodPost, "/workspaces/ws-existing/agent-sessions/session/interactions/11111111-1111-4111-8111-111111111111/answer", strings.NewReader(body))
	req.SetPathValue("workspaceId", "ws-existing")
	req.SetPathValue("sessionId", "session")
	req.SetPathValue("interactionId", "11111111-1111-4111-8111-111111111111")
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-SAM-Node-Id", "node-1")
	req.Header.Set("X-SAM-Workspace-Id", "ws-existing")

	rec := httptest.NewRecorder()
	s.handleAcpInteractionAnswer(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestAcpInteractionAnswerEndpointRequiresActiveSessionHost(t *testing.T) {
	validator, privateKey := newWorkspaceCreateJWTValidator(t, "node-1")
	s := newContractTestServer()
	s.config.NodeID = "node-1"
	s.jwtValidator = validator
	s.executionRuntimeID = "runtime-vm-01"
	token := signWorkspaceCreateNodeToken(t, privateKey, "node-1", "ws-existing")
	body := `{"protocolVersion":1,"interactionId":"11111111-1111-4111-8111-111111111111","generation":"22222222-2222-4222-8222-222222222222","runtimeIdentity":"runtime-vm-01","decision":{"kind":"selected_option","optionId":"allow","answerHash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}`
	req := httptest.NewRequest(http.MethodPost, "/workspaces/ws-existing/agent-sessions/missing/interactions/11111111-1111-4111-8111-111111111111/answer", strings.NewReader(body))
	req.SetPathValue("workspaceId", "ws-existing")
	req.SetPathValue("sessionId", "missing")
	req.SetPathValue("interactionId", "11111111-1111-4111-8111-111111111111")
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-SAM-Node-Id", "node-1")
	req.Header.Set("X-SAM-Workspace-Id", "ws-existing")

	rec := httptest.NewRecorder()
	s.handleAcpInteractionAnswer(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestAcpInteractionAnswerEndpointRejectsStaleRuntimeIdentity(t *testing.T) {
	validator, privateKey := newWorkspaceCreateJWTValidator(t, "node-1")
	s := newContractTestServer()
	s.config.NodeID = "node-1"
	s.jwtValidator = validator
	s.executionRuntimeID = "runtime-current"
	s.sessionHosts["ws-existing:session"] = acp.NewSessionHost(acp.SessionHostConfig{})
	token := signWorkspaceCreateNodeToken(t, privateKey, "node-1", "ws-existing")

	body := `{"protocolVersion":1,"interactionId":"11111111-1111-4111-8111-111111111111","generation":"22222222-2222-4222-8222-222222222222","runtimeIdentity":"runtime-old","decision":{"kind":"selected_option","optionId":"allow","answerHash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}`
	req := httptest.NewRequest(http.MethodPost, "/workspaces/ws-existing/agent-sessions/session/interactions/11111111-1111-4111-8111-111111111111/answer", strings.NewReader(body))
	req.SetPathValue("workspaceId", "ws-existing")
	req.SetPathValue("sessionId", "session")
	req.SetPathValue("interactionId", "11111111-1111-4111-8111-111111111111")
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-SAM-Node-Id", "node-1")
	req.Header.Set("X-SAM-Workspace-Id", "ws-existing")

	rec := httptest.NewRecorder()
	s.handleAcpInteractionAnswer(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d body=%s", rec.Code, rec.Body.String())
	}
	var response acpInteractionAnswerResponse
	if err := json.NewDecoder(rec.Body).Decode(&response); err != nil {
		t.Fatal(err)
	}
	if response.Status != "stale_generation" || response.RuntimeIdentity != "runtime-current" {
		t.Fatalf("response = %+v", response)
	}
}

func TestPromptReceiptObserverDurablyCompletesOnce(t *testing.T) {
	store, err := persistence.Open(filepath.Join(t.TempDir(), "receipts.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	s := &Server{store: store, executionRuntimeID: "runtime-1"}
	_, _, _, err = store.AcceptPromptDelivery("ws", "session", "delivery", 1, "hash")
	if err != nil {
		t.Fatal(err)
	}
	_, claimed, err := store.ClaimPromptDelivery("ws", "session", "delivery", s.executionRuntimeID)
	if err != nil || !claimed {
		t.Fatalf("claim=%v err=%v", claimed, err)
	}
	observer := s.promptReceiptObserver("ws", "session", "delivery")
	observer("end_turn", nil)
	observer("fatal_error", errors.New("late duplicate"))
	receipt, err := store.GetPromptDelivery("ws", "session", "delivery", s.executionRuntimeID)
	if err != nil {
		t.Fatal(err)
	}
	if receipt.State != persistence.PromptReceiptCompleted || receipt.CompletedAt == nil {
		t.Fatalf("receipt changed after late duplicate: %+v", receipt)
	}
}

func TestAgentCapabilitiesAdvertiseVersionedInertExecutionFeatures(t *testing.T) {
	s := &Server{executionRuntimeID: "runtime-vm-01", config: &config.Config{
		ACPCheckpointPreemptGrace:    30 * time.Second,
		ACPCheckpointPreemptMaxGrace: 2 * time.Minute,
		ACPCheckpointRolloverTimeout: 2 * time.Minute,
	}}
	capabilities := s.agentCapabilities()
	if capabilities["protocolVersion"] != vmExecutionProtocolVersion {
		t.Fatalf("protocolVersion = %v", capabilities["protocolVersion"])
	}
	receipts := capabilities["promptReceipts"].(map[string]interface{})
	if receipts["supported"] != true {
		t.Fatalf("prompt receipts = %#v", receipts)
	}
	interactions := capabilities["interactions"].(map[string]interface{})
	if interactions["supported"] != true || interactions["version"] != acpInteractionCapabilityVersion {
		t.Fatalf("interactions = %#v", interactions)
	}
	contract := capabilities["sessionRuntimeContract"].(map[string]interface{})
	if contract["supported"] != true || contract["version"] != 1 {
		t.Fatalf("session runtime contract = %#v", contract)
	}
	rollover := capabilities["checkpointRollover"].(map[string]interface{})
	if rollover["supported"] != true || rollover["automatic"] != false {
		t.Fatalf("checkpoint rollover = %#v", rollover)
	}
	if rollover["defaultGraceMs"] != int64(30_000) || rollover["operationTimeoutMs"] != int64(120_000) {
		t.Fatalf("checkpoint defaults = %#v", rollover)
	}

	fixture := loadDurableExecutionProtocolFixture(t)
	assertJSONContractEqual(t, capabilities, fixture.Capabilities)
}

func TestVersionedPromptResponseMatchesSharedProtocolFixture(t *testing.T) {
	fixture := loadDurableExecutionProtocolFixture(t)
	acceptedAt := int64(1_786_312_800_123)
	response := versionedPromptResponse{
		Status:    "accepted",
		SessionID: "session-01",
		Receipt: persistence.PromptDeliveryReceipt{
			DeliveryID:      "delivery-01",
			State:           persistence.PromptReceiptInFlight,
			RuntimeIdentity: "runtime-vm-01",
			AcceptedAt:      &acceptedAt,
		},
	}
	assertJSONContractEqual(t, response, fixture.NewPrompt)
}

func TestVersionedPromptHTTPResponsesMatchSharedProtocolFixture(t *testing.T) {
	fixture := loadDurableExecutionProtocolFixture(t)
	acceptedAt := int64(1_786_312_800_123)
	receipt := persistence.PromptDeliveryReceipt{
		DeliveryID:      "delivery-01",
		State:           persistence.PromptReceiptInFlight,
		RuntimeIdentity: "runtime-vm-01",
		AcceptedAt:      &acceptedAt,
	}
	tests := []struct {
		name       string
		statusCode int
		status     string
		fixture    json.RawMessage
	}{
		{name: "new", statusCode: http.StatusAccepted, status: "accepted", fixture: fixture.NewPrompt},
		{name: "duplicate", statusCode: http.StatusOK, status: "duplicate", fixture: fixture.DuplicatePrompt},
		{name: "conflict", statusCode: http.StatusConflict, status: "conflict", fixture: fixture.ConflictPrompt},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			writeVersionedPromptResponse(recorder, tc.statusCode, tc.status, "session-01", receipt)
			if recorder.Code != tc.statusCode {
				t.Fatalf("status = %d, want %d", recorder.Code, tc.statusCode)
			}
			assertJSONContractEqual(t, json.RawMessage(recorder.Body.Bytes()), tc.fixture)
		})
	}

	notReadyReceipt := receipt
	notReadyReceipt.State = persistence.PromptReceiptAccepted
	recorder := httptest.NewRecorder()
	writeVersionedPromptResponse(recorder, http.StatusConflict, "not_ready", "session-01", notReadyReceipt)
	if recorder.Code != http.StatusConflict {
		t.Fatalf("not_ready status = %d, want 409", recorder.Code)
	}
	assertJSONContractEqual(t, json.RawMessage(recorder.Body.Bytes()), fixture.NotReadyPrompt)

	// A prompt whose turn could not be put on record is refused with the same unclaimed receipt,
	// narrowed by a reason so SAM does not take it for a busy agent.
	recorder = httptest.NewRecorder()
	writeTurnNotSavedResponse(recorder, "session-01", notReadyReceipt)
	if recorder.Code != http.StatusConflict {
		t.Fatalf("turn-not-saved status = %d, want 409", recorder.Code)
	}
	assertJSONContractEqual(t, json.RawMessage(recorder.Body.Bytes()), fixture.NotSavedPrompt)
}

func TestPromptReceiptNotFoundHTTPResponseMatchesSharedProtocolFixture(t *testing.T) {
	fixture := loadDurableExecutionProtocolFixture(t)
	s := &Server{executionRuntimeID: "runtime-vm-01"}
	recorder := httptest.NewRecorder()
	s.writePromptReceiptNotFound(recorder, "delivery-01")
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", recorder.Code)
	}
	assertJSONContractEqual(t, json.RawMessage(recorder.Body.Bytes()), fixture.NotFoundReceipt)
}

// A receipt the agent never took is what a lost refusal leaves behind. SAM reads it as "not taken"
// and sends again, so its stored shape (still accepted, no runtime identity) is part of the contract.
func TestUnclaimedPromptReceiptMatchesSharedProtocolFixture(t *testing.T) {
	fixture := loadDurableExecutionProtocolFixture(t)
	store, err := persistence.Open(filepath.Join(t.TempDir(), "vm-agent.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if _, created, _, err := store.AcceptPromptDelivery("ws-01", "session-01", "delivery-01", 1, "hash"); err != nil || !created {
		t.Fatalf("accept prompt delivery: created=%v err=%v", created, err)
	}
	receipt, err := store.GetPromptDelivery("ws-01", "session-01", "delivery-01", "runtime-vm-01")
	if err != nil {
		t.Fatalf("get prompt delivery: %v", err)
	}
	if receipt.AcceptedAt == nil {
		t.Fatal("unclaimed receipt has no acceptedAt")
	}
	acceptedAt := int64(1_786_312_800_123) // the fixture's fixed clock
	receipt.AcceptedAt = &acceptedAt
	assertJSONContractEqual(t, receipt, fixture.UnclaimedReceipt)
}

func TestVersionedPromptConflictMatchesSharedProtocolFixture(t *testing.T) {
	fixture := loadDurableExecutionProtocolFixture(t)
	acceptedAt := int64(1_786_312_800_123)
	response := versionedPromptResponse{
		Status:    "conflict",
		SessionID: "session-01",
		Receipt: persistence.PromptDeliveryReceipt{
			DeliveryID:      "delivery-01",
			State:           persistence.PromptReceiptInFlight,
			RuntimeIdentity: "runtime-vm-01",
			AcceptedAt:      &acceptedAt,
		},
	}
	assertJSONContractEqual(t, response, fixture.ConflictPrompt)
}

func TestAmbiguousPromptReceiptMatchesSharedProtocolFixture(t *testing.T) {
	fixture := loadDurableExecutionProtocolFixture(t)
	acceptedAt := int64(1_786_312_800_123)
	completedAt := int64(1_786_312_801_123)
	receipt := persistence.PromptDeliveryReceipt{
		DeliveryID:      "delivery-01",
		State:           persistence.PromptReceiptAmbiguous,
		RuntimeIdentity: "runtime-vm-01",
		AcceptedAt:      &acceptedAt,
		CompletedAt:     &completedAt,
	}
	assertJSONContractEqual(t, receipt, fixture.AmbiguousReceipt)
}

type durableExecutionProtocolFixture struct {
	Capabilities     json.RawMessage `json:"capabilities"`
	NewPrompt        json.RawMessage `json:"newPrompt"`
	DuplicatePrompt  json.RawMessage `json:"duplicatePrompt"`
	NotReadyPrompt   json.RawMessage `json:"notReadyPrompt"`
	NotSavedPrompt   json.RawMessage `json:"notSavedPrompt"`
	ConflictPrompt   json.RawMessage `json:"conflictPrompt"`
	AmbiguousReceipt json.RawMessage `json:"ambiguousReceipt"`
	NotFoundReceipt  json.RawMessage `json:"notFoundReceipt"`
	UnclaimedReceipt json.RawMessage `json:"unclaimedReceipt"`
	InjectedSteer    json.RawMessage `json:"injectedSteer"`
	NotConsumedSteer json.RawMessage `json:"notConsumedSteer"`
	AmbiguousSteer   json.RawMessage `json:"ambiguousSteer"`
}

func loadDurableExecutionProtocolFixture(t *testing.T) durableExecutionProtocolFixture {
	t.Helper()
	path := filepath.Join("..", "..", "..", "..", "tests", "fixtures", "durable-execution-protocol-v1.json")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read shared protocol fixture: %v", err)
	}
	var fixture durableExecutionProtocolFixture
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatalf("decode shared protocol fixture: %v", err)
	}
	return fixture
}

func assertJSONContractEqual(t *testing.T, actual interface{}, expected json.RawMessage) {
	t.Helper()
	actualJSON, err := json.Marshal(actual)
	if err != nil {
		t.Fatalf("encode actual contract: %v", err)
	}
	var actualValue interface{}
	var expectedValue interface{}
	if err := json.Unmarshal(actualJSON, &actualValue); err != nil {
		t.Fatalf("decode actual contract: %v", err)
	}
	if err := json.Unmarshal(expected, &expectedValue); err != nil {
		t.Fatalf("decode expected contract: %v", err)
	}
	if !reflect.DeepEqual(actualValue, expectedValue) {
		t.Fatalf("contract mismatch\nactual:   %s\nexpected: %s", actualJSON, expected)
	}
}

func TestExecutionProtocolIDsAreURLSafeAndBounded(t *testing.T) {
	for _, valid := range []string{"01KZK586BN98BRDGKC44V12HT0", "delivery-1", "worker:attempt_2.v1"} {
		if !validExecutionProtocolID(valid, maxDeliveryIDLength) {
			t.Fatalf("valid ID rejected: %q", valid)
		}
	}
	for _, invalid := range []string{"", "contains/slash", "contains space", "line\nbreak"} {
		if validExecutionProtocolID(invalid, maxDeliveryIDLength) {
			t.Fatalf("invalid ID accepted: %q", invalid)
		}
	}
}

// A prompt for a chat with no session host yet (after a restart, before the host reopens) is refused
// with this exact text. The API reads the text, not just the 404, to tell this refusal from a proxy or
// tunnel miss: an attention answer is released for the person to send again (chat-attention.ts,
// isAgentRefusalBeforeDispatch), and the prompt and steer adapters and the Instant runtime treat it as
// "not dispatched". Changing the text breaks all of them.
func TestAPromptForAChatWithNoSessionHostIsRefusedWithTheTextSAMReads(t *testing.T) {
	s := newContractTestServer()
	s.config.NodeID = "node-test" // the node nodeManagementPOST signs for
	rec := nodeManagementPOST(t, s, s.handleSendPrompt, "ws", "session", "/",
		map[string]any{"prompt": "my answer", "protocolVersion": vmExecutionProtocolVersion, "deliveryId": "attention-answer"})
	if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "no active agent session found") {
		t.Fatalf("status %d body %s", rec.Code, rec.Body.String())
	}
}
