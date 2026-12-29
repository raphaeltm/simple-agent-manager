package server

import (
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
)

// What a sleep saves from outside the repository, and in which order
// (tasks: 2026-12-25-sleep-keeps-what-matters).
//
// Required: the agent's conversation and small harness files; also large ones when nothing names
// the current conversation. If any of it cannot be saved the snapshot is degraded. When a file
// names the current conversation it is saved before all other required files, so that what does
// not fit is a helper's log and not the conversation
// (tasks: 2026-12-28-sleep-save-size-admin-setting).
//
// Optional, in this order: ~/keep, files attached to the chat, large harness files that are not
// this conversation (older conversations, logs), then the rest of HOME. Optional files that do
// not fit, or cannot be read, are left out and recorded in manifest.leftOut. They never fail the
// save: one downloaded toolchain used to cost the user the whole session.

// snapshotKeepDir is the HOME folder agents are told to use for files that must survive a sleep.
// The text that names it is in apps/api/src/routes/mcp/sleep-instructions.ts.
const snapshotKeepDir = "keep"

// snapshotAttachmentsDir is where the control plane puts files attached to a chat
// (transferWorkspaceAttachments, apps/api/src/services/workspace-attachments.ts). It is outside
// HOME and the repository, so it needs its own root. A variable so tests can move it.
var snapshotAttachmentsDir = "/workspaces/.private"

// snapshotHarnessPaths are the HOME paths that hold conversations and harness state. A path here
// is required, except large files of other conversations; everything else in HOME is optional.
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
// Files at least this large are a group of their own and go last, except the current conversation,
// which goes first whatever its size. It is also the size from which a
// harness file is optional when another file is known to be the current conversation.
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
	// Important marks files the agent or a person put there on purpose and that did not fit:
	// repository files, ~/keep and attached files. The control plane asks the agent about them
	// before it stops the machine (apps/api/src/services/session-sleep-question.ts).
	Important bool `json:"important,omitempty"`
}

// snapshotConversation names the conversation a wake resumes.
type snapshotConversation struct {
	agentType    string
	acpSessionID string
}

// file reports whether a harness file is this conversation. Only harnesses that name the file
// after the session are recognized; for the others every harness file stays required.
func (c snapshotConversation) file(rel string) bool {
	if c.acpSessionID == "" {
		return false
	}
	name := filepath.Base(filepath.FromSlash(rel))
	switch c.agentType {
	case "claude-code":
		return name == c.acpSessionID+".jsonl"
	case "openai-codex":
		// rollout-<timestamp>-<thread>[_<rollout>].jsonl: going back in a thread starts a new rollout.
		base, isJSONL := strings.CutSuffix(name, ".jsonl")
		base, isRollout := strings.CutPrefix(base, "rollout-")
		_, rest, named := strings.Cut("-"+base, "-"+c.acpSessionID)
		return isJSONL && isRollout && named && (rest == "" || strings.HasPrefix(rest, "_"))
	}
	return false
}

// owns reports whether a wake needs a harness file for this conversation: the conversation itself,
// or a file in a folder named after the session, where Claude Code keeps its subagents' part.
func (c snapshotConversation) owns(rel string) bool {
	return c.file(rel) || slices.Contains(strings.Split(filepath.ToSlash(filepath.Dir(filepath.FromSlash(rel))), "/"), c.acpSessionID)
}

const (
	snapshotLeftOutTooBig     = "did not fit in the save"
	snapshotLeftOutTooMany    = "too many files"
	snapshotLeftOutUnreadable = "could not be read"
	snapshotLeftOutPartly     = "only some of its files could be read"
	snapshotLeftOutLink       = "link to data outside the saved folders"
	snapshotLeftOutTime       = "saving took too long"
)

// snapshotRequiredPlan sorts one root's harness entries.
type snapshotRequiredPlan struct {
	groups  []*snapshotHomeGroup   // must be saved
	others  []*snapshotHomeGroup   // large files that are not the conversation; saved if they fit
	leftOut []snapshotLeftOutEntry // the same, but over the per-file limit
	skipped []snapshotSkippedEntry // required and cannot be saved at all: degrades the snapshot
	tooBig  bool                   // a skipped entry is over the per-file limit
}

// planRequiredSnapshotGroups turns harness entries into groups, in the order they are saved.
// conversation tells large files that a wake needs from ones it does not; nil means they cannot be
// told apart, so all are needed and the order is that of the listing.
//
// With a conversation the order is: the folders the conversation file is in, the conversation file,
// the small files, then the large files of its helpers. A save that runs out of room drops groups
// from the end, and a wake without the conversation file starts an empty chat.
func planRequiredSnapshotGroups(root snapshotArchiveRoot, entries []snapshotInventoryEntry, fileLimit int64, conversation *snapshotConversation) snapshotRequiredPlan {
	var plan snapshotRequiredPlan
	var first, large []*snapshotHomeGroup
	folders := conversationFolders(entries, conversation)
	var leading, current *snapshotHomeGroup
	for _, entry := range entries {
		display := snapshotDisplayPath(root.logicalName, entry.rel)
		needed := conversation == nil || conversation.owns(entry.rel)
		switch {
		case entry.kind == "d" && folders[entry.rel]:
			// Before the file, or a restore would create the folder itself and lose its mode.
			if leading == nil {
				leading = &snapshotHomeGroup{label: display}
			}
			leading.add(entry)
		case entry.kind == "d":
			current = plan.addSmall(current, display, entry)
		case plan.refuses(root, entry, display, fileLimit, needed):
		case conversation != nil && conversation.file(entry.rel):
			first = append(first, singleFileGroup(display, entry))
		case entry.size < snapshotRequiredChunkBytes:
			current = plan.addSmall(current, display, entry)
		case needed:
			large = append(large, singleFileGroup(display, entry))
		default:
			plan.others = append(plan.others, singleFileGroup(display, entry))
		}
	}
	smallestFirst(first)
	smallestFirst(large)
	smallestFirst(plan.others)
	if leading != nil {
		first = append([]*snapshotHomeGroup{leading}, first...)
	}
	plan.groups = slices.Concat(first, plan.groups, large)
	return plan
}

// refuses records an entry that cannot be saved, because it is not a regular file or is over the
// per-file limit, and reports whether it did.
func (plan *snapshotRequiredPlan) refuses(root snapshotArchiveRoot, entry snapshotInventoryEntry, display string, fileLimit int64, needed bool) bool {
	switch {
	case entry.kind != "f":
		lost := nonRegularSnapshotEntry(display, snapshotOmittedKindForFindType(entry.kind), root.path, entry.rel, entry.linkTarget)
		if lost.omittedKind != "" && entry.kind == "l" && root.leadsToHarnessState(entry.rel) {
			// The link is not restored, so the harness would not find its conversations after a wake.
			lost = snapshotSkippedEntry{Path: display, Reason: "symbolic link to the agent's state"}
		}
		plan.skipped = append(plan.skipped, lost)
	case entry.size > fileLimit && !needed && entry.size >= snapshotRequiredChunkBytes:
		plan.leftOut = append(plan.leftOut, snapshotLeftOutEntry{Path: display, Reason: snapshotLeftOutTooBig, SizeBytes: entry.size, Files: 1})
	case entry.size > fileLimit:
		plan.tooBig = true
		plan.skipped = append(plan.skipped, snapshotSkippedEntry{Path: display, Reason: "entry exceeds size threshold", SizeBytes: entry.size})
	default:
		return false
	}
	return true
}

// addSmall puts entry in the current chunk group, or in a new one when that group is full, and
// returns the group it went into.
func (plan *snapshotRequiredPlan) addSmall(current *snapshotHomeGroup, display string, entry snapshotInventoryEntry) *snapshotHomeGroup {
	if current == nil || current.bytes+entry.size > snapshotRequiredChunkBytes {
		current = &snapshotHomeGroup{label: display}
		plan.groups = append(plan.groups, current)
	}
	current.add(entry)
	return current
}

// singleFileGroup is a group of one file, saved or dropped by itself.
func singleFileGroup(display string, entry snapshotInventoryEntry) *snapshotHomeGroup {
	return &snapshotHomeGroup{label: display, entries: []snapshotInventoryEntry{entry}, bytes: entry.size, files: 1}
}

// conversationFolders returns the folders that hold the current conversation file, up to the root.
func conversationFolders(entries []snapshotInventoryEntry, conversation *snapshotConversation) map[string]bool {
	if conversation == nil {
		return nil
	}
	folders := make(map[string]bool)
	for _, entry := range entries {
		if entry.kind != "f" || !conversation.file(entry.rel) {
			continue
		}
		for dir := path.Dir(entry.rel); dir != "." && dir != "/" && !folders[dir]; dir = path.Dir(dir) {
			folders[dir] = true
		}
	}
	return folders
}

func smallestFirst(groups []*snapshotHomeGroup) {
	sort.SliceStable(groups, func(i, j int) bool { return groups[i].bytes < groups[j].bytes })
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
	smallestFirst(kept)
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
