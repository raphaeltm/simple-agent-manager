package server

import (
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
)

// samToolsStandIn is the token a slot agent holds when the trusted side keeps the real one: it stays
// the same across SAM's deliveries to the chat.
const samToolsStandIn = acp.SamToolsStandInPrefix + "stand-in-of-the-chat"

func (h *mcpRenewalHarness) deliver() {
	h.s.registerSessionMcpServers(mcpRenewalWorkspace, mcpRenewalSession, []acp.McpServerEntry{
		{URL: "http://127.0.0.1:4100/mcp", Token: samToolsStandIn, Name: acp.SamMcpServerName},
	})
}

// A refused or unavailable renewal does not outlive the delivery it was about: SAM delivering the
// chat's servers again (a start with a new token, which the trusted side keeps behind the same
// stand-in) starts renewal over.
func TestSamMcpTokenRenewal_ANewDeliveryBehindTheSameStandInIsRenewed(t *testing.T) {
	for name, latch := range map[string]func() (int, string){
		"refused":     reply(404, `{"error":"NOT_FOUND","message":"MCP token not found"}`),
		"unavailable": reply(409, `{"error":"MCP_TOKEN_RENEWAL_UNAVAILABLE","message":"renewal is not available"}`),
	} {
		t.Run(name, func(t *testing.T) {
			h := newMcpRenewalHarness(t, samToolsStandIn)
			h.deliver()
			h.cp.answer(latch)
			h.pass(0)
			h.pass(2 * time.Hour)
			if h.cp.requestCount() != 1 {
				t.Fatalf("requests after the latch: %d", h.cp.requestCount())
			}
			h.deliver()
			h.cp.answer(notDueReply(mcpRenewalEpoch.Add(24*time.Hour), 3600))
			h.pass(time.Minute)
			if h.cp.requestCount() != 2 || h.cp.requests[1].body["mcpToken"] != samToolsStandIn {
				t.Fatalf("the new delivery was not checked (requests %d)", h.cp.requestCount())
			}
		})
	}
}

// A pass already asking about the previous delivery when SAM delivers again does not write its answer
// over the new delivery's fresh start.
func TestSamMcpTokenRenewal_APassUnderWayDoesNotOverwriteANewDelivery(t *testing.T) {
	h := newMcpRenewalHarness(t, samToolsStandIn)
	h.deliver()
	asked, release := make(chan struct{}), make(chan struct{})
	h.cp.answer(func() (int, string) {
		close(asked)
		<-release
		return 404, `{"error":"NOT_FOUND","message":"MCP token not found"}`
	})
	done := make(chan struct{})
	go func() {
		defer close(done)
		h.s.renewDueSamMcpTokensOnce()
	}()
	<-asked
	h.deliver()
	close(release)
	<-done
	if h.state().refused {
		t.Fatal("the refusal of the previous delivery was kept for the new one")
	}
	h.cp.answer(notDueReply(mcpRenewalEpoch.Add(24*time.Hour), 3600))
	h.pass(time.Minute)
	if h.cp.requestCount() != 2 {
		t.Fatalf("the new delivery was not checked (requests %d)", h.cp.requestCount())
	}
}
