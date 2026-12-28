package resourcehistory

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestNetworkAuditConcurrentChatsSharePrivateDestination(t *testing.T) {
	c := New(Config{SessionID: "original"})
	first := c.BeginNetworkRelay("original")
	defer first.Done()
	connect := NetworkReport{Host: "my_service", Port: 443, Connections: 1}
	first.RecordNetworkReport(connect)
	c.UpdateAttribution(Attribution{SessionID: "next"})
	second := c.BeginNetworkRelay("next")
	defer second.Done()
	second.RecordNetworkReport(connect)
	// Late counters from the older adapter still belong to its own chat.
	first.RecordNetworkReport(NetworkReport{Host: "my_service", Port: 443, SentBytes: 47})
	a := c.audit
	if a.Truncated || len(a.Rows) != 2 {
		t.Fatalf("private destination lost or merged: %+v", a)
	}
	if a.Rows[0].SessionID != "next" || a.Rows[0].SentBytes != 0 ||
		a.Rows[1].SessionID != "original" || a.Rows[1].SentBytes != 47 || a.Rows[1].Connections != 1 {
		t.Fatalf("wrong chat attribution: %+v", a.Rows)
	}
}

func TestNetworkAuditBlockedRelayDisclosesLossAndRejectsLateReports(t *testing.T) {
	got := make(chan auditUpload, 1)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var body auditUpload
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		select {
		case got <- body:
		default:
			t.Error("unexpected second upload")
		}
	}))
	defer api.Close()
	c := New(Config{
		ControlPlaneURL: api.URL, ProjectID: "project", WorkspaceID: "workspace",
		SpoolDir: t.TempDir(), CallbackToken: func() string { return "test" },
	})
	relay := c.BeginNetworkRelay("original")
	defer relay.Done()
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	c.Stop(ctx)
	select {
	case upload := <-got:
		if upload.NetworkAudit == nil || !upload.NetworkAudit.Truncated {
			t.Fatal("blocked reader did not mark final upload incomplete")
		}
	default:
		t.Fatal("blocked reader starved final upload")
	}
	relay.RecordNetworkReport(NetworkReport{Host: "my_service", Port: 443, Connections: 1})
	if c.audit != nil || c.BeginNetworkRelay("late") != nil {
		t.Fatal("accepted reports after shutdown")
	}
}
