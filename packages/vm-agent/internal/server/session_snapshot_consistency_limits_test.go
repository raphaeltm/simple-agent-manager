package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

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
			forEachSnapshotRuntime(t, compressedSnapshotConfig(1<<30, uncompressed), func(t *testing.T, trip *sleepRoundTrip) {
				trip.agentType = tc.agentType
				path := filepath.Join(trip.home, tc.conversation)
				if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
					t.Fatal(err)
				}
				record := nativeCaptureRecord(tc.agentType, strings.Repeat("x", 3800))
				if !json.Valid([]byte(strings.TrimSuffix(record, "\n"))) {
					t.Fatal("invalid native record fixture")
				}
				block := bytes.Repeat([]byte(record), 32)
				initial := int64(uncompressed-64*1024) / int64(len(record)) * int64(len(record))
				file, err := os.Create(path)
				if err != nil {
					t.Fatal(err)
				}
				hash := sha256.New()
				written, err := io.CopyN(io.MultiWriter(file, hash), &repeatedSnapshotBlock{block: block}, initial)
				closeErr := file.Close()
				if err != nil || closeErr != nil || written != initial {
					t.Fatalf("write large transcript: %d %v %v", written, err, closeErr)
				}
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
			})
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

// Small other conversations stay required even when the active conversation is known. File
// format, not ownership/priority, decides whether a paused partial record is safe to archive.
func TestSleepWaitsForOtherRequiredConversationRecords(t *testing.T) {
	for _, tc := range conversationFirstCases {
		t.Run(tc.agentType, func(t *testing.T) {
			forEachSnapshotRuntime(t, compressedSnapshotConfig(8*testMiB, 16*testMiB), func(t *testing.T, trip *sleepRoundTrip) {
				trip.agentType = tc.agentType
				other := strings.Replace(tc.conversation, "acp-1", "acp-0", 1)
				initial := captureTranscript(tc.agentType)
				writeNestedHomeFile(t, trip.home, tc.conversation, nativeCaptureRecord(tc.agentType, "current conversation"))
				writeNestedHomeFile(t, trip.home, other, initial)
				record := nativeCaptureRecord(tc.agentType, "complete older conversation")
				partial, rest := record[:len(record)/2], record[len(record)/2:]
				reads := 0
				installCaptureWriter(t, other, func() {
					reads++
					if reads == 1 {
						appendCaptureRecord(t, filepath.Join(trip.home, other), partial)
					}
					if reads == 3 {
						appendCaptureRecord(t, filepath.Join(trip.home, other), rest)
					}
				})
				trip.mustSleepCompletely()
				if reads < 4 {
					t.Fatal(fmt.Sprintf("accepted partial non-current record after %d reads", reads))
				}
				home := trip.wakeWhatWasSaved()
				assertRestoredTranscript(t, home, other, initial+partial+rest)
				assertRestoredTranscript(t, home, tc.conversation, nativeCaptureRecord(tc.agentType, "current conversation"))
			})
		})
	}
}
