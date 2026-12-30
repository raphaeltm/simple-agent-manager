package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/samtools"
)

const machineSlotSecret = "slot-secret-of-ws-1"

// machineBroker stands in for the machine service's broker (internal/machine/broker.go): it takes
// hand-overs only at samtools.MachineWorkspaceTokenPath below the slot's address, with the slot's
// secret, decodes them as samtools.MachineTokenHandOver, and answers with the queued statuses. It
// passes the slot's node heartbeat on as accepted, as the broker does when SAM accepts it.
type machineBroker struct {
	mu         sync.Mutex
	tokens     []string
	answers    []int // status per hand-over; 200 once these run out
	heartbeats int
}

func (b *machineBroker) serve(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost && r.URL.Path == "/slots/ws-1/api/nodes/node-1/heartbeat" &&
		r.Header.Get("Authorization") == "Bearer "+machineSlotSecret {
		b.mu.Lock()
		b.heartbeats++
		b.mu.Unlock()
		_, _ = w.Write([]byte(`{}`))
		return
	}
	if r.Method != http.MethodPost || r.URL.Path != "/slots/ws-1"+samtools.MachineWorkspaceTokenPath ||
		r.Header.Get("Authorization") != "Bearer "+machineSlotSecret {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	var handOver samtools.MachineTokenHandOver
	if json.NewDecoder(r.Body).Decode(&handOver) != nil || handOver.Token == "" {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	b.mu.Lock()
	b.tokens = append(b.tokens, handOver.Token)
	status := http.StatusOK
	if len(b.answers) > 0 {
		status, b.answers = b.answers[0], b.answers[1:]
	}
	b.mu.Unlock()
	w.WriteHeader(status)
	_, _ = w.Write([]byte(`{"reason":"` + samtools.MachineTokenNotNewer + `"}`))
}

// heartbeat sends the slot's real node heartbeat (sendNodeHeartbeat), which starts a hand-over pass
// when it succeeds, and waits for that pass to have run.
func heartbeat(t *testing.T, s *Server, b *machineBroker) {
	t.Helper()
	b.mu.Lock()
	before := b.heartbeats
	b.mu.Unlock()
	passes := handOverPasses(s)
	if !s.sendNodeHeartbeat() {
		t.Fatal("the node heartbeat failed")
	}
	b.mu.Lock()
	sent := b.heartbeats
	b.mu.Unlock()
	if sent != before+1 {
		t.Fatalf("the heartbeat did not reach the broker (%d before, %d after)", before, sent)
	}
	// The pass runs in its own goroutine; wait until it has returned, not for a fixed time.
	waitForHandOver(t, "the heartbeat's pass to end", func() bool { return handOverPasses(s) > passes })
}

// handOverPassCounts counts, per slot server, the hand-over passes that have returned, through the
// handOverPassEnded seam. Tests in this file do not run in parallel.
var handOverPassCounts sync.Map // *Server → *atomic.Int64

func countHandOverPasses(t *testing.T, s *Server) {
	t.Helper()
	handOverPassCounts.Store(s, new(atomic.Int64))
	ended := func(srv *Server) {
		if count, ok := handOverPassCounts.Load(srv); ok {
			count.(*atomic.Int64).Add(1)
		}
	}
	handOverPassEnded.Store(&ended)
	t.Cleanup(func() {
		handOverPassEnded.Store(nil)
		handOverPassCounts.Delete(s)
	})
}

func handOverPasses(s *Server) int64 {
	count, ok := handOverPassCounts.Load(s)
	if !ok {
		return 0
	}
	return count.(*atomic.Int64).Load()
}

func (b *machineBroker) received() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]string(nil), b.tokens...)
}

// machineSlotServer is a slot agent of a machine service that carries the chats' AI route
// (config.EnvSlotAIRoute), or a rented VM's agent when slotAIRoute is false. Its workspace ws-1 holds
// the token SAM created it with; the control plane accepts only the token a hibernate delivers.
func machineSlotServer(t *testing.T, broker *machineBroker, slotAIRoute bool) (*Server, *snapshotCallbackRecorder, func(body string)) {
	t.Helper()
	home := t.TempDir()
	if err := os.WriteFile(filepath.Join(home, ".gitconfig"), []byte("[user]\n\tname = t\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, ".codex"))
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(home, ".claude"))
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, ".local", "share"))

	rec := &snapshotCallbackRecorder{tokens: map[string][]string{}, done: make(chan struct{})}
	controlPlane := httptest.NewServer(http.HandlerFunc(rec.serve))
	t.Cleanup(controlPlane.Close)
	brokers := httptest.NewServer(http.HandlerFunc(broker.serve))
	t.Cleanup(brokers.Close)

	validator, key := newWorkspaceCreateJWTValidator(t, "node-1")
	s := &Server{
		config: &config.Config{
			Role:                                 config.RoleStandalone,
			NodeID:                               "node-1",
			ControlPlaneURL:                      controlPlane.URL,
			NodeControlPlaneURL:                  brokers.URL + "/slots/ws-1",
			CallbackToken:                        machineSlotSecret,
			SlotAIRoute:                          slotAIRoute,
			SlotAIRouteTimeout:                   5 * time.Second,
			SessionSnapshotOperationTimeout:      time.Minute,
			SessionSnapshotProgressReportTimeout: 5 * time.Second,
		},
		jwtValidator:  validator,
		callbackToken: machineSlotSecret, // a slot's node identity is its secret (New)
		workspaces: map[string]*WorkspaceRuntime{
			"ws-1": {ID: "ws-1", CallbackToken: hibernateExpiredToken, WorkspaceDir: hibernateTestRepo(t), Status: "running"},
		},
	}
	countHandOverPasses(t, s)
	hibernate := func(body string) {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/workspaces/ws-1/agent-sessions/agent-1/hibernate", bytes.NewBufferString(body))
		req.SetPathValue("workspaceId", "ws-1")
		req.SetPathValue("sessionId", "agent-1")
		req.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(t, key, "node-1", "ws-1"))
		req.Header.Set("X-SAM-Node-Id", "node-1")
		req.Header.Set("X-SAM-Workspace-Id", "ws-1")
		recorder := httptest.NewRecorder()
		s.handleHibernateAgentSession(recorder, req)
		if recorder.Code != http.StatusAccepted {
			t.Fatalf("hibernate status = %d, want 202: %s", recorder.Code, recorder.Body.String())
		}
		select {
		case <-rec.done:
		case <-time.After(45 * time.Second):
			t.Fatalf("capture never reported completion or failure; callbacks seen: %v", rec.seen())
		}
	}
	return s, rec, hibernate
}

const hibernateWithDeliveredToken = `{"chatSessionId":"chat-1","runtime":"vm","agentType":"claude-code","background":true,"workspaceCallbackToken":"` + hibernateFreshToken + `"}`

func waitForHandOver(t *testing.T, what string, done func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !done() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// Each checkpoint (hibernate) delivery carries a fresh workspace credential, which the slot's agent
// takes on; on a person's own machine it must reach the machine service, whose copy the chat's AI
// route presents (internal/machine/sam_tools_ai.go). Before the hand-over, the machine's copy stayed
// the creation token and every AI call failed with 401 once that expired.
func TestMachineSlotHandsTheCheckpointsCredentialToTheMachine(t *testing.T) {
	broker := &machineBroker{}
	s, rec, hibernate := machineSlotServer(t, broker, true)
	hibernate(hibernateWithDeliveredToken)
	// Liveness: the capture itself ran on the delivered credential.
	if prepare := rec.seen()["/session-snapshot/prepare"]; len(prepare) == 0 || prepare[0] != hibernateFreshToken {
		t.Fatalf("prepare tokens = %v, want the delivered token", prepare)
	}
	waitForHandOver(t, "the hand-over", func() bool { return len(broker.received()) > 0 })
	if got := broker.received(); got[len(got)-1] != hibernateFreshToken {
		t.Fatal("the machine service was handed something other than the delivered credential")
	}
	// A heartbeat's pass hands nothing over again once the machine has taken it.
	heartbeat(t, s, broker)
	if n := len(broker.received()); n != 1 {
		t.Fatalf("the taken credential was handed over %d times", n)
	}
}

// A hand-over the broker could not take is tried again after the next heartbeat; one the machine
// refused for good is not repeated for that credential.
func TestMachineSlotRetriesAFailedHandOverAndStopsOnARefusal(t *testing.T) {
	broker := &machineBroker{answers: []int{http.StatusBadGateway}}
	s, _, hibernate := machineSlotServer(t, broker, true)
	hibernate(hibernateWithDeliveredToken)
	waitForHandOver(t, "the first hand-over", func() bool { return len(broker.received()) == 1 })
	waitForHandOver(t, "the first pass to end", func() bool {
		if !s.machineToken.running.TryLock() {
			return false
		}
		s.machineToken.running.Unlock()
		return true
	})
	heartbeat(t, s, broker)
	if got := broker.received(); len(got) != 2 || got[1] != hibernateFreshToken {
		t.Fatalf("the failed hand-over was not tried again: %d hand-overs", len(got))
	}

	refused := &machineBroker{answers: []int{http.StatusConflict}}
	s2, _, hibernate2 := machineSlotServer(t, refused, true)
	hibernate2(hibernateWithDeliveredToken)
	waitForHandOver(t, "the refused hand-over", func() bool { return len(refused.received()) == 1 })
	waitForHandOver(t, "the pass to end", func() bool {
		if !s2.machineToken.running.TryLock() {
			return false
		}
		s2.machineToken.running.Unlock()
		return true
	})
	heartbeat(t, s2, refused)
	if n := len(refused.received()); n != 1 {
		t.Fatalf("a credential the machine refused for good was handed over %d times", n)
	}
}

// Before SAM's create delivery a slot's runtime can hold the slot's own secret as its token. That is
// not a workspace credential: the heartbeat's pass hands it over not at all, and hands over the
// credential SAM delivers next.
func TestMachineSlotNeverHandsOverItsOwnSecret(t *testing.T) {
	broker := &machineBroker{}
	s, _, hibernate := machineSlotServer(t, broker, true)
	s.workspaceMu.Lock()
	s.workspaces["ws-1"].CallbackToken = machineSlotSecret
	s.workspaceMu.Unlock()
	heartbeat(t, s, broker)
	if n := len(broker.received()); n != 0 {
		t.Fatalf("the slot's secret was handed over (%d hand-overs)", n)
	}
	hibernate(hibernateWithDeliveredToken)
	waitForHandOver(t, "the delivered credential's hand-over", func() bool { return len(broker.received()) == 1 })
	if got := broker.received(); got[0] != hibernateFreshToken {
		t.Fatal("control: the delivered credential was not the one handed over")
	}
}

// Control: a rented VM's agent (no machine AI route) keeps no second copy and hands nothing over,
// while still taking the delivered credential on.
func TestRentedVMAgentHandsNothingToAMachine(t *testing.T) {
	broker := &machineBroker{}
	s, rec, hibernate := machineSlotServer(t, broker, false)
	hibernate(hibernateWithDeliveredToken)
	if prepare := rec.seen()["/session-snapshot/prepare"]; len(prepare) == 0 || prepare[0] != hibernateFreshToken {
		t.Fatalf("prepare tokens = %v, want the delivered token", prepare)
	}
	s.handOverWorkspaceTokensToMachineOnce()
	time.Sleep(100 * time.Millisecond)
	if n := len(broker.received()); n != 0 {
		t.Fatalf("a rented VM's agent handed over %d credentials", n)
	}
	if runtime, _ := s.getWorkspaceRuntime("ws-1"); strings.TrimSpace(runtime.CallbackToken) != hibernateFreshToken {
		t.Fatal("the delivered credential was not taken on")
	}
}
