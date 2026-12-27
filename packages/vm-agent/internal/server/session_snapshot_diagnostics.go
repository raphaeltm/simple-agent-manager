package server

import (
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"path/filepath"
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

// snapshotDiagnosticSignedParameter catches SigV4 parameters with no URL scheme around them,
// however they are joined (?, &, &amp; or a JSON \u0026 escape): an object store's XML error
// body can echo the request path and query.
var snapshotDiagnosticSignedParameter = regexp.MustCompile(`(?i)x-amz-(?:signature|credential|security-token)=[^&\s"'<>#\\]*`)

// sanitizeSnapshotDiagnostic removes URL query strings and redacts credential shapes. The
// URL's scheme, host and path stay, so the diagnostic still says which object failed.
func sanitizeSnapshotDiagnostic(text string) string {
	if text == "" {
		return text
	}
	text = snapshotDiagnosticURLQuery.ReplaceAllString(text, "${1}?[REDACTED]")
	text = snapshotDiagnosticSignedParameter.ReplaceAllString(text, "[REDACTED]")
	return diagredact.Text(text)
}

// snapshotDiagnosticError carries a sanitized message while keeping the error chain, so
// errors.Is(err, context.DeadlineExceeded) still works for callers.
type snapshotDiagnosticError struct {
	message string
	err     error
}

func (e *snapshotDiagnosticError) Error() string { return e.message }
func (e *snapshotDiagnosticError) Unwrap() error { return e.err }

// sanitizedSnapshotError keeps the cause but not a *url.Error wrapper, whose URL field would
// still hold the presigned URL for anything that unwraps and formats it.
func sanitizedSnapshotError(err error) error {
	if err == nil {
		return nil
	}
	cause := err
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		cause = urlErr.Err
	}
	return &snapshotDiagnosticError{message: sanitizeSnapshotDiagnostic(err.Error()), err: cause}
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
	for index := range manifest.LeftOut {
		manifest.LeftOut[index].Path = sanitizeSnapshotDiagnostic(manifest.LeftOut[index].Path)
	}
}

// Non-regular HOME entries cannot be snapshotted: restore rejects links and special entries as
// a security boundary (validateSnapshotHomeTar), and sockets and FIFOs belong to a running
// process. Recording every one of them as a skipped file marked the snapshot
// "entries-skipped", which sleep refuses, so one 23-byte PulseAudio runtime link left by
// Chromium kept a chat awake until the bounded fallback slept it without its files
// (2026-12-09).
//
// Only entries whose loss loses no data are omitted (recorded in manifest.omitted, so the
// snapshot still says exactly what it does not contain, without degrading it):
//   - sockets, FIFOs and devices: process state, never restorable;
//   - symbolic links into the snapshot root itself (their target is captured), into per-boot
//     runtime directories, or into the image's system directories, which hold no user data
//     and come back with the image (snapshotNoDataLinkPrefixes; a HOME virtualenv's
//     bin/python -> /usr/bin/python3 is the common case).
//
// A link to anything else, for example ~/.claude -> /persist/claude, still degrades the
// snapshot: the walk does not follow links, so that target's data really would be lost.
const (
	snapshotOmittedKindSymlink = "symlink"
	snapshotOmittedKindSocket  = "socket"
	snapshotOmittedKindFIFO    = "fifo"
	snapshotOmittedKindDevice  = "device"
	snapshotOmittedKindOther   = "other"

	// snapshotOmittedEntriesMax bounds the omitted list sent with /complete; the full count is
	// kept in omittedCount. It is a wire-format bound, not a tunable, and must stay at or below
	// the control plane's SESSION_SNAPSHOT_OMITTED_ENTRIES_MAX (200,
	// apps/api/src/routes/workspaces/session-snapshot-manifest.ts), which rejects a longer list.
	snapshotOmittedEntriesMax   = 50
	snapshotOmittedPathMaxBytes = 512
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

// snapshotNoDataLinkPrefixes are per-boot runtime locations and image system directories. A
// link into them carries no user data a snapshot could hold.
var snapshotNoDataLinkPrefixes = []string{
	"/tmp", "/run", "/var/run", "/dev", "/proc", "/sys",
	"/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc", "/opt", "/nix", "/snap",
}

// nonRegularSnapshotEntry decides how a non-regular, non-directory entry is recorded. root is
// the absolute snapshot root, rel the entry's path under it, linkTarget the raw symlink target
// (ignored for other kinds).
func nonRegularSnapshotEntry(displayPath, kind, root, rel, linkTarget string) snapshotSkippedEntry {
	if kind != snapshotOmittedKindSymlink || symlinkTargetIsRuntimeOrInside(root, rel, linkTarget) {
		return omittedSnapshotEntry(displayPath, kind)
	}
	return snapshotSkippedEntry{Path: displayPath, Reason: "symbolic link to data outside the snapshot"}
}

func symlinkTargetIsRuntimeOrInside(root, rel, linkTarget string) bool {
	if linkTarget == "" {
		return false
	}
	target := linkTarget
	if !filepath.IsAbs(target) {
		target = filepath.Join(root, filepath.Dir(rel), target)
	}
	target = filepath.Clean(target)
	root = filepath.Clean(root)
	if target == root || strings.HasPrefix(target, root+string(filepath.Separator)) {
		return true
	}
	return snapshotPathHasPrefix(target, snapshotNoDataLinkPrefixes)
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
		if len(manifest.Omitted) < snapshotOmittedEntriesMax {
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
