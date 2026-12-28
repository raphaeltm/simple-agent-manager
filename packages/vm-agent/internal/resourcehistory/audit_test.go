package resourcehistory

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"sync"
	"testing"
	"time"
)

func TestNetworkFinalAuditOnlyFlush(t *testing.T) {
	c := New(Config{SpoolDir: t.TempDir()})
	c.chunkStartedAt = time.Now()
	c.RecordNetworkReport(NetworkReport{Host: "example.org", Port: 443, Connections: 1})
	c.RecordNetworkReport(NetworkReport{Host: "example.org", Port: 443, ReceivedBytes: 1024})
	c.RecordNetworkReport(NetworkReport{Host: "user@invalid/path", Port: 443})
	c.RecordPreview("FR", 3000)
	c.RecordPreview("FR", 3000)
	body, ok := c.buildUpload(true)
	if !ok {
		t.Fatal("dropped final observation")
	}
	compressed, err := base64.StdEncoding.DecodeString(body.CompressedBase64)
	if err != nil {
		t.Fatal(err)
	}
	reader, err := gzip.NewReader(bytes.NewReader(compressed))
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	var payload chunkPayload
	if err = json.NewDecoder(reader).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	a := payload.NetworkAudit
	if a == nil || !a.Truncated || len(a.Rows) != 1 || a.Rows[0].ReceivedBytes != 1024 || a.Rows[0].Connections != 1 || len(a.Previews) != 1 || a.Previews[0].Requests != 2 {
		t.Fatalf("bad aggregation: %+v", a)
	}
	if _, ok = c.buildUpload(true); ok {
		t.Fatal("repeated report")
	}
}

func TestAuditKeepsMostRecentTuples(t *testing.T) {
	for _, step := range []time.Duration{time.Second, 0} {
		t.Run(step.String(), func(t *testing.T) { checkAuditRecency(t, step) })
	}
}

func checkAuditRecency(t *testing.T, step time.Duration) {
	t.Helper()
	now := time.Unix(1000, 0)
	c := New(Config{Now: func() time.Time { return now }})
	record := func(port int) {
		c.RecordNetworkReport(NetworkReport{Host: "example.org", Port: port, Connections: 1, SentBytes: 7})
		c.RecordPreview("FR", port)
		now = now.Add(step)
	}
	first := now.UnixMilli()
	for port := 1; port <= 64; port++ {
		record(port)
	}
	refreshed := now.UnixMilli()
	record(1)
	if c.audit.Truncated {
		t.Fatal("refreshing an existing tuple at capacity lost data")
	}
	record(65)
	record(66)
	a := c.audit
	if !a.Truncated || len(a.Rows) != 64 || len(a.Previews) != 64 {
		t.Fatalf("overflow: %d rows, %d previews, truncated=%t", len(a.Rows), len(a.Previews), a.Truncated)
	}
	for i, port := range map[int]int{0: 4, 61: 1, 62: 65, 63: 66} {
		if a.Rows[i].Port != port || a.Previews[i].Port != port {
			t.Errorf("position %d: want port %d, got %d and %d", i, port, a.Rows[i].Port, a.Previews[i].Port)
		}
	}
	row, preview := a.Rows[61], a.Previews[61]
	if row.Connections != 2 || row.SentBytes != 14 || preview.Requests != 2 ||
		row.FirstSeen != first || row.LastSeen != refreshed || preview.LastSeen != refreshed {
		t.Errorf("refresh lost history: %+v %+v", row, preview)
	}
}

func TestAuditOverflowFlagForEachList(t *testing.T) {
	outgoing, incoming := New(Config{}), New(Config{})
	for port := 1; port <= 65; port++ {
		outgoing.RecordNetworkReport(NetworkReport{Host: "example.org", Port: port, Connections: 1})
		incoming.RecordPreview("FR", port)
	}
	if !outgoing.audit.Truncated || !incoming.audit.Truncated {
		t.Fatal("either list overflowing should mark the batch truncated")
	}
}

func TestNetworkAuditMaxRows(t *testing.T) {
	c := New(Config{})
	record := func(port int) {
		c.RecordNetworkReport(NetworkReport{Host: "example.org", Port: port, Connections: 1})
		c.RecordPreview("FR", port)
	}
	c.SetNetworkAuditMaxRows(128)
	for port := 1; port <= 128; port++ {
		record(port)
	}
	if c.audit.Truncated || len(c.audit.Rows) != 128 || len(c.audit.Previews) != 128 {
		t.Fatal("collector retained the default limit after raising it")
	}
	record(1)
	c.SetNetworkAuditMaxRows(2)
	if !c.audit.Truncated || len(c.audit.Rows) != 2 || len(c.audit.Previews) != 2 {
		t.Fatal("lowering the limit must trim the current batch immediately")
	}
	for i, port := range []int{128, 1} {
		if c.audit.Rows[i].Port != port || c.audit.Previews[i].Port != port {
			t.Errorf("lost recent port %d", port)
		}
	}
	c.SetNetworkAuditMaxRows(1)
	record(2)
	if len(c.audit.Rows) != 1 || len(c.audit.Previews) != 1 || c.audit.Rows[0].Port != 2 || c.audit.Previews[0].Port != 2 {
		t.Fatal("new observations must still respect the reduced limit")
	}
}

func TestNetworkAuditInvalidLimitsUseDefault(t *testing.T) {
	c := New(Config{})
	for _, invalid := range []int{0, -1, 129} {
		c.SetNetworkAuditMaxRows(1)
		c.SetNetworkAuditMaxRows(invalid)
		for port := 1; port <= 65; port++ {
			c.RecordNetworkReport(NetworkReport{Host: "example.org", Port: port})
			c.RecordPreview("FR", port)
		}
		if len(c.audit.Rows) != 64 || len(c.audit.Previews) != 64 {
			t.Errorf("limit %d did not fall back to 64", invalid)
		}
	}
}

func TestNetworkAuditConcurrentLimits(t *testing.T) {
	c := New(Config{})
	var wg sync.WaitGroup
	wg.Go(func() {
		for i := range 500 {
			c.SetNetworkAuditMaxRows(1 + i%128)
		}
	})
	for port := 1; port <= 500; port++ {
		c.RecordNetworkReport(NetworkReport{Host: "example.org", Port: port})
		c.RecordPreview("FR", port)
	}
	wg.Wait()
	c.SetNetworkAuditMaxRows(1)
	if !c.audit.Truncated || len(c.audit.Rows) != 1 || len(c.audit.Previews) != 1 ||
		c.audit.Rows[0].Port != 500 || c.audit.Previews[0].Port != 500 {
		t.Fatal("lost the final observations across concurrent changes")
	}
}
