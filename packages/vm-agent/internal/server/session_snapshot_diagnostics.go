package server

import (
	"fmt"
	"io/fs"
	"regexp"
	"strings"

	"github.com/workspace/vm-agent/internal/diagredact"
)

// Snapshot diagnostics are stored by the control plane: in session_snapshots.manifest_json,
// the R2 manifest copy, capture_error and the sleep/wake trace. A Go transport error embeds
// the request URL, and a snapshot artifact URL is a presigned R2 URL whose query string is the
// signature. Signed URLs must never be stored (Raphaël, 2026-12-10), so every diagnostic
// that leaves the agent drops URL query strings before anything else sees it.
var snapshotDiagnosticURLQuery = regexp.MustCompile(`(?i)(https?://[^\s"'<>?#]+)\?[^\s"'<>#]*`)

// sanitizeSnapshotDiagnostic removes URL query strings and redacts credential shapes. The
// URL's scheme, host and path stay, so the diagnostic still says which object failed.
func sanitizeSnapshotDiagnostic(text string) string {
	if text == "" {
		return text
	}
	return diagredact.Text(snapshotDiagnosticURLQuery.ReplaceAllString(text, "${1}?[REDACTED]"))
}

// sanitizeSnapshotManifestDiagnostics applies sanitizeSnapshotDiagnostic to every free-text
// field of the manifest the control plane persists.
func sanitizeSnapshotManifestDiagnostics(manifest *snapshotManifest) {
	for index := range manifest.Skipped {
		manifest.Skipped[index].Path = sanitizeSnapshotDiagnostic(manifest.Skipped[index].Path)
		manifest.Skipped[index].Reason = sanitizeSnapshotDiagnostic(manifest.Skipped[index].Reason)
	}
	for index := range manifest.Omitted {
		manifest.Omitted[index].Path = sanitizeSnapshotDiagnostic(manifest.Omitted[index].Path)
	}
}

// Non-regular HOME entries (symbolic links, sockets, FIFOs, devices) cannot be snapshotted:
// restore rejects links and special entries as a security boundary (validateSnapshotHomeTar),
// and sockets and FIFOs belong to a running process. Recording them as skipped files marked
// the snapshot "entries-skipped", which sleep refuses, so one 23-byte PulseAudio runtime link
// left by Chromium kept a chat awake until the bounded fallback slept it without its files
// (2026-12-09). They are now listed as omitted: recorded in the manifest, so the snapshot
// still says exactly what it did not contain, without degrading it.
const (
	snapshotOmittedKindSymlink = "symlink"
	snapshotOmittedKindSocket  = "socket"
	snapshotOmittedKindFIFO    = "fifo"
	snapshotOmittedKindDevice  = "device"
	snapshotOmittedKindOther   = "other"

	// defaultSnapshotOmittedEntriesMax bounds the omitted list sent with /complete; the full
	// count is kept in omittedCount.
	defaultSnapshotOmittedEntriesMax = 50
	snapshotOmittedPathMaxBytes      = 512
)

func snapshotOmittedKindForMode(mode fs.FileMode) string {
	switch {
	case mode&fs.ModeSymlink != 0:
		return snapshotOmittedKindSymlink
	case mode&fs.ModeSocket != 0:
		return snapshotOmittedKindSocket
	case mode&fs.ModeNamedPipe != 0:
		return snapshotOmittedKindFIFO
	case mode&fs.ModeDevice != 0 || mode&fs.ModeCharDevice != 0:
		return snapshotOmittedKindDevice
	default:
		return snapshotOmittedKindOther
	}
}

// snapshotOmittedKindForFindType maps a GNU find %y letter.
func snapshotOmittedKindForFindType(letter string) string {
	switch letter {
	case "l":
		return snapshotOmittedKindSymlink
	case "s":
		return snapshotOmittedKindSocket
	case "p":
		return snapshotOmittedKindFIFO
	case "b", "c":
		return snapshotOmittedKindDevice
	default:
		return snapshotOmittedKindOther
	}
}

func omittedSnapshotEntry(path, kind string) snapshotSkippedEntry {
	return snapshotSkippedEntry{Path: path, Reason: "omitted " + kind, omittedKind: kind}
}

// applySnapshotOmittedEntries moves omitted entries out of Skipped, which marks data loss,
// into the bounded Omitted list.
func applySnapshotOmittedEntries(manifest *snapshotManifest) {
	kept := manifest.Skipped[:0]
	for _, entry := range manifest.Skipped {
		if entry.omittedKind == "" {
			kept = append(kept, entry)
			continue
		}
		manifest.OmittedCount++
		if len(manifest.Omitted) < defaultSnapshotOmittedEntriesMax {
			manifest.Omitted = append(manifest.Omitted, snapshotOmittedEntry{
				Path: truncateSnapshotText(entry.Path, snapshotOmittedPathMaxBytes),
				Kind: entry.omittedKind,
			})
		}
	}
	manifest.Skipped = kept
}

const (
	snapshotPurposeSleep      = "sleep"
	snapshotPurposeCheckpoint = "checkpoint"
)

// snapshotTraceOperation is the lifecycle trace operation for a capture.
func snapshotTraceOperation(purpose string) string {
	if purpose == snapshotPurposeCheckpoint {
		return snapshotPurposeCheckpoint
	}
	return snapshotPurposeSleep
}

// snapshotDegradationForTrace returns nil for a complete snapshot. Otherwise it names the
// first failed artifact phase and summarises the first skipped entries, already sanitized.
func snapshotDegradationForTrace(manifest snapshotManifest, failedPhase string) *snapshotTraceDegradation {
	if manifest.Status == "available" {
		return nil
	}
	reasons := make([]string, 0, snapshotTraceDegradationReasons)
	for _, entry := range manifest.Skipped {
		if len(reasons) == snapshotTraceDegradationReasons {
			break
		}
		reasons = append(reasons, entry.Path+": "+entry.Reason)
	}
	reason := fmt.Sprintf("snapshot %s (%s)", manifest.Status, manifest.Degradation)
	if len(reasons) > 0 {
		reason += ": " + strings.Join(reasons, "; ")
	}
	return &snapshotTraceDegradation{failedPhase: failedPhase, reason: reason}
}

// snapshotTraceDegradationReasons bounds the skipped entries quoted in a degraded trace.
const snapshotTraceDegradationReasons = 3
