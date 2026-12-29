//go:build !race

package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"hash"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// CI runs this volume fixture separately without race instrumentation, which makes the
// codec far slower than the production build. Writer/error interleavings stay in the race suite.
// Test the retry at the delivered outer limit without retaining GiB strings in memory. All
// records use the harness's native message envelope; byte/hash equality proves every record
// survived, and the fixture validates its repeated record before writing it.
func TestSleepRetriesConversationAtUncompressedLimit(t *testing.T) {
	if testing.Short() {
		t.Skip("streams nearly 2 GiB through capture, retry and restore per runtime/layout")
	}
	const uncompressed = 2 << 30
	for _, tc := range conversationFirstCases {
		t.Run(tc.agentType, func(t *testing.T) {
			forEachSnapshotRuntime(t, compressedSnapshotConfig(1<<30, uncompressed), func(t *testing.T, trip *sleepRoundTrip) { captureConversationAtUncompressedLimit(t, trip, tc) })
		})
	}
}

type repeatedSnapshotBlock struct {
	block  []byte
	offset int
}

func (r *repeatedSnapshotBlock) Read(p []byte) (int, error) {
	n := 0
	for n < len(p) {
		copied := copy(p[n:], r.block[r.offset:])
		n += copied
		r.offset = (r.offset + copied) % len(r.block)
	}
	return n, nil
}

func captureConversationAtUncompressedLimit(t *testing.T, trip *sleepRoundTrip, tc conversationFirstCase) {
	trip.agentType = tc.agentType
	path := filepath.Join(trip.home, tc.conversation)
	hash, initial := writeLargeNativeTranscript(t, path, tc.agentType)
	appended := nativeCaptureRecord(tc.agentType, "written during capture")
	reads := 0
	var retryStarted time.Time
	installCaptureWriter(t, tc.conversation, func() {
		reads++
		if reads == 1 {
			appendCaptureRecord(t, path, appended)
			_, _ = hash.Write([]byte(appended))
		}
		if reads == 2 {
			retryStarted = time.Now()
		}
	})
	started := time.Now()
	trip.mustSleepCompletely()
	if reads != 2 {
		t.Fatalf("read %d times, want one failed and one stable attempt", reads)
	}
	elapsed, retryElapsed := time.Since(started), time.Since(retryStarted)
	home := trip.wakeWhatWasSaved()
	restored, err := os.Open(filepath.Join(home, tc.conversation))
	if err != nil {
		t.Fatal(err)
	}
	defer restored.Close()
	actual := sha256.New()
	size, err := io.Copy(actual, restored)
	if err != nil || size != initial+int64(len(appended)) || !bytes.Equal(actual.Sum(nil), hash.Sum(nil)) {
		t.Fatalf("restored %d bytes (%v), want exact %d bytes and hash", size, err, initial+int64(len(appended)))
	}
	last := []byte{0}
	if _, err := restored.ReadAt(last, size-1); err != nil || last[0] != '\n' {
		t.Fatalf("torn final record: %v", err)
	}
	t.Logf("%d bytes: capture including failed attempt=%s, stable retry+remaining save=%s (%.1f MiB/s); exact restore hash PASS", size, elapsed, retryElapsed, float64(size)/testMiB/retryElapsed.Seconds())
}

func writeLargeNativeTranscript(t *testing.T, path, agentType string) (hash.Hash, int64) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	record := nativeCaptureRecord(agentType, strings.Repeat("x", 3800))
	if !json.Valid([]byte(strings.TrimSuffix(record, "\n"))) {
		t.Fatal("invalid native record fixture")
	}
	block := bytes.Repeat([]byte(record), 32)
	initial := int64((2<<30)-64*1024) / int64(len(record)) * int64(len(record))
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.New()
	written, err := io.CopyN(io.MultiWriter(file, digest), &repeatedSnapshotBlock{block: block}, initial)
	closeErr := file.Close()
	if err != nil || closeErr != nil || written != initial {
		t.Fatalf("write large transcript: %d %v %v", written, err, closeErr)
	}
	return digest, initial
}
