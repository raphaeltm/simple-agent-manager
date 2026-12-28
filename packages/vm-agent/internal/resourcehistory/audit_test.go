package resourcehistory

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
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
