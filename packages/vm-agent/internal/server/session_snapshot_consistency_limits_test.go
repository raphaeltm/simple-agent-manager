package server

import (
	"path/filepath"
	"strings"
	"testing"
)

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
					t.Fatalf("accepted partial non-current record after %d reads", reads)
				}
				home := trip.wakeWhatWasSaved()
				assertRestoredTranscript(t, home, other, initial+partial+rest)
				assertRestoredTranscript(t, home, tc.conversation, nativeCaptureRecord(tc.agentType, "current conversation"))
			})
		})
	}
}
