package server

import (
	"path/filepath"
	"slices"
	"sort"
	"strings"
)

// What a sleep saves from outside the repository, and in which order
// (tasks: 2026-12-25-sleep-keeps-what-matters).
//
// Required: the agent's conversation and harness state. If any of it cannot be saved the
// snapshot is degraded, exactly as before.
//
// Optional, in this order: ~/keep, files attached to the chat, then the rest of HOME. Optional
// files that do not fit, or cannot be read, are left out and recorded in manifest.leftOut. They
// never fail the save: one downloaded toolchain used to cost the user the whole session.

// snapshotKeepDir is the HOME folder agents are told to use for files that must survive a sleep.
// The text that names it is in apps/api/src/routes/mcp/sleep-instructions.ts.
const snapshotKeepDir = "keep"

// snapshotAttachmentsDir is where the control plane puts files attached to a chat
// (transferWorkspaceAttachments, apps/api/src/services/workspace-attachments.ts). It is outside
// HOME and the repository, so it needs its own root. A variable so tests can move it.
var snapshotAttachmentsDir = "/workspaces/.private"

// snapshotHarnessPaths are the HOME paths that hold conversations and harness state. A path here
// is required; everything else in HOME is optional.
var snapshotHarnessPaths = []string{
	".claude", ".claude.json",
	".codex",
	".gemini", // Gemini CLI chats, and Antigravity conversations in antigravity-acp
	".config/opencode", ".local/share/opencode",
	".local/share/amp",
	".vibe",
}

// snapshotRequiredChunkBytes splits required state into groups that are saved or dropped one by
// one, so a huge log that does not fit cannot take the rest of the conversation state with it.
// Files at least this large are a group of their own and go last.
const snapshotRequiredChunkBytes int64 = 8 * 1024 * 1024

// snapshotScope is one part of a root, listed and saved on its own so that a flood of ordinary
// files cannot cut the more important parts out of the listing.
type snapshotScope int

const (
	snapshotScopeHarness snapshotScope = iota // conversations and harness state
	snapshotScopeKeep                         // ~/keep
	snapshotScopeRest                         // everything else in the root
)

// paths returns which paths of a root the scope lists (nil for the whole root) and which of them
// it leaves to other scopes and roots. Only HOME is divided.
func (scope snapshotScope) paths(root snapshotArchiveRoot) (only, except []string) {
	if root.logicalName != "" {
		return nil, nil
	}
	switch scope {
	case snapshotScopeHarness:
		return slices.Concat(snapshotHarnessPaths, root.linked), nil
	case snapshotScopeKeep:
		return []string{snapshotKeepDir}, root.relocated
	default:
		return nil, append(append([]string{snapshotKeepDir}, snapshotHarnessPaths...), root.relocated...)
	}
}

type snapshotInventoryEntry struct {
	kind       string // GNU find %y letter: d, f, l, s, p, b, c
	size       int64
	rel        string
	linkTarget string
}

type snapshotHomeGroup struct {
	label   string // as shown to the agent, for example "~/go"
	entries []snapshotInventoryEntry
	bytes   int64
	files   int
	tooBig  bool // holds a file over the per-file limit
}

type snapshotLeftOutEntry struct {
	Path      string `json:"path"`
	Reason    string `json:"reason"`
	SizeBytes int64  `json:"sizeBytes,omitempty"`
	Files     int    `json:"files,omitempty"`
}

const (
	snapshotLeftOutTooBig     = "did not fit in the save"
	snapshotLeftOutTooMany    = "too many files"
	snapshotLeftOutUnreadable = "could not be read"
	snapshotLeftOutPartly     = "only some of its files could be read"
	snapshotLeftOutLink       = "link to data outside the saved folders"
	snapshotLeftOutTime       = "saving took too long"
)

// planRequiredSnapshotGroups turns harness entries into groups. Entries that cannot be saved at
// all are returned as skipped, which degrades the snapshot.
func planRequiredSnapshotGroups(root snapshotArchiveRoot, entries []snapshotInventoryEntry, fileLimit int64) ([]*snapshotHomeGroup, []snapshotSkippedEntry) {
	var skipped []snapshotSkippedEntry
	var chunks, large []*snapshotHomeGroup
	var current *snapshotHomeGroup
	for _, entry := range entries {
		display := snapshotDisplayPath(root.logicalName, entry.rel)
		switch {
		case entry.kind == "d":
		case entry.kind != "f":
			lost := nonRegularSnapshotEntry(display, snapshotOmittedKindForFindType(entry.kind), root.path, entry.rel, entry.linkTarget)
			if lost.omittedKind != "" && entry.kind == "l" && root.leadsToHarnessState(entry.rel) {
				// The link is not restored, so the harness would not find its conversations after a wake.
				lost = snapshotSkippedEntry{Path: display, Reason: "symbolic link to the agent's state"}
			}
			skipped = append(skipped, lost)
			continue
		case entry.size > fileLimit:
			skipped = append(skipped, snapshotSkippedEntry{Path: display, Reason: "entry exceeds size threshold", SizeBytes: entry.size})
			continue
		case entry.size >= snapshotRequiredChunkBytes:
			large = append(large, &snapshotHomeGroup{label: display, entries: []snapshotInventoryEntry{entry}, bytes: entry.size, files: 1})
			continue
		}
		if current == nil || current.bytes+entry.size > snapshotRequiredChunkBytes {
			current = &snapshotHomeGroup{label: display}
			chunks = append(chunks, current)
		}
		current.add(entry)
	}
	sort.SliceStable(large, func(i, j int) bool { return large[i].bytes < large[j].bytes })
	return append(chunks, large...), skipped
}

// leadsToHarnessState reports whether rel is a harness state path in HOME, or a parent of one.
func (r snapshotArchiveRoot) leadsToHarnessState(rel string) bool {
	return r.logicalName == "" && slices.ContainsFunc(slices.Concat(snapshotHarnessPaths, r.linked), func(path string) bool {
		return path == rel || strings.HasPrefix(path, rel+"/")
	})
}

// planOptionalSnapshotGroups groups optional entries by folder, smallest
// first. A folder is saved whole or left out whole, because half a toolchain or half a
// dataset looks usable and is not. truncated means the inventory was cut short, so the last
// folder seen may be incomplete and is dropped.
func planOptionalSnapshotGroups(root snapshotArchiveRoot, entries []snapshotInventoryEntry, truncated bool, fileLimit int64) ([]*snapshotHomeGroup, []snapshotSkippedEntry, []snapshotLeftOutEntry) {
	var omitted []snapshotSkippedEntry
	var leftOut []snapshotLeftOutEntry
	byKey := make(map[string]*snapshotHomeGroup)
	var groups []*snapshotHomeGroup
	var last *snapshotHomeGroup
	for _, entry := range entries {
		if entry.kind != "d" && entry.kind != "f" {
			display := snapshotDisplayPath(root.logicalName, entry.rel)
			recorded := nonRegularSnapshotEntry(display, snapshotOmittedKindForFindType(entry.kind), root.path, entry.rel, entry.linkTarget)
			if recorded.omittedKind != "" {
				omitted = append(omitted, recorded)
			} else {
				leftOut = append(leftOut, snapshotLeftOutEntry{Path: display, Reason: snapshotLeftOutLink, Files: 1})
			}
			continue
		}
		key := snapshotGroupKey(root.logicalName, entry.rel)
		group := byKey[key]
		if group == nil {
			group = &snapshotHomeGroup{label: snapshotDisplayPath(root.logicalName, key)}
			byKey[key] = group
			groups = append(groups, group)
		}
		group.add(entry)
		group.tooBig = group.tooBig || entry.size > fileLimit && entry.kind == "f"
		last = group
	}
	kept := groups[:0]
	for _, group := range groups {
		switch {
		case truncated && group == last:
			leftOut = append(leftOut, snapshotLeftOutEntry{Path: group.label, Reason: snapshotLeftOutTooMany})
		case group.tooBig:
			leftOut = append(leftOut, group.leftOut(snapshotLeftOutTooBig))
		default:
			kept = append(kept, group)
		}
	}
	sort.SliceStable(kept, func(i, j int) bool { return kept[i].bytes < kept[j].bytes })
	return kept, omitted, leftOut
}

func (g *snapshotHomeGroup) add(entry snapshotInventoryEntry) {
	g.entries = append(g.entries, entry)
	if entry.kind == "f" {
		g.bytes += entry.size
		g.files++
	}
}

func (g *snapshotHomeGroup) leftOut(reason string) snapshotLeftOutEntry {
	return snapshotLeftOutEntry{Path: g.label, Reason: reason, SizeBytes: g.bytes, Files: g.files}
}

// snapshotGroupKey is the folder an optional entry belongs to. Folders that only collect other
// tools' folders are split one level further, so one large tool does not take the others along.
func snapshotGroupKey(logicalName, rel string) string {
	parts := strings.Split(filepath.ToSlash(filepath.Clean(rel)), "/")
	depth := 1
	if logicalName == "" {
		switch {
		case parts[0] == ".local" && len(parts) > 1 && (parts[1] == "share" || parts[1] == "state"):
			depth = 3
		case parts[0] == snapshotKeepDir, parts[0] == ".config", parts[0] == ".local":
			depth = 2
		}
	}
	return strings.Join(parts[:min(depth, len(parts))], "/")
}
