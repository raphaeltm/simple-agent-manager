package server

import (
	"archive/tar"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
	"time"
)

// errSnapshotArchiveWrite marks a failure writing the archive itself. Unlike an unreadable
// optional file it can never be skipped over.
var errSnapshotArchiveWrite = errors.New("write snapshot archive")

type snapshotHomeLimits struct {
	compression string
	// archiveBytes limits the finished archive; contentBytes the files in it before compression.
	archiveBytes int64
	contentBytes int64
	fileBytes    int64
}

// snapshotHomeArchiver saves everything outside the repository into one archive. The required
// part is written first and its size is known before the repository bundle is made; the optional
// part is added afterwards, into whatever room the bundle leaves.
type snapshotHomeArchiver struct {
	source       snapshotHomeSource
	limits       snapshotHomeLimits
	writer       *snapshotArchiveWriter
	conversation snapshotConversation
	roots        []snapshotArchiveRoot
	skipped      []snapshotSkippedEntry
	leftOut      []snapshotLeftOutEntry
	// others holds large harness files that a wake does not need, per root, for captureOptional.
	others map[string][]*snapshotHomeGroup
	// requiredTooBig means some required state did not fit, so this archive cannot resume the agent.
	requiredTooBig bool
}

func newSnapshotHomeArchiver(source snapshotHomeSource, limits snapshotHomeLimits, conversation snapshotConversation) (*snapshotHomeArchiver, error) {
	writer, err := newSnapshotArchiveWriter(limits)
	if err != nil {
		return nil, err
	}
	return &snapshotHomeArchiver{source: source, limits: limits, writer: writer, conversation: conversation, others: make(map[string][]*snapshotHomeGroup)}, nil
}

func (a *snapshotHomeArchiver) size() int64 { return a.writer.size + snapshotArchiveTrailerBytes }

func (a *snapshotHomeArchiver) discard() { a.writer.discard() }

func (a *snapshotHomeArchiver) takeSkipped() []snapshotSkippedEntry {
	skipped := a.skipped
	a.skipped = nil
	return skipped
}

// captureRequired saves the agent's conversation and harness state. An error means none of it can
// be trusted; state that merely does not fit is recorded as skipped.
func (a *snapshotHomeArchiver) captureRequired(ctx context.Context) error {
	roots, err := a.source.roots(ctx)
	if err != nil {
		return err
	}
	a.roots = roots
	inventories, order, conversation, err := a.requiredInventories(ctx, roots)
	if err != nil {
		return err
	}
	for _, index := range order {
		if err := a.saveRequiredRoot(ctx, roots[index], inventories[index], conversation); err != nil {
			return err
		}
	}
	return nil
}

// requiredInventories lists the agent state of every root and the order to save the roots in.
// The roots that hold the conversation come first, the others after them in their own order: an
// agent folder kept outside HOME must not use the room the conversation needs. The conversation
// is nil when no root holds a file of it.
func (a *snapshotHomeArchiver) requiredInventories(ctx context.Context, roots []snapshotArchiveRoot) ([][]snapshotInventoryEntry, []int, *snapshotConversation, error) {
	inventories := make([][]snapshotInventoryEntry, len(roots))
	var conversation *snapshotConversation
	var first, later []int
	for index, root := range roots {
		if root.logicalName == snapshotRootAttachments {
			continue
		}
		entries, truncated, err := a.source.inventory(ctx, root, snapshotScopeHarness)
		if err != nil {
			return nil, nil, nil, err
		}
		// A list that was cut short hides conversation files, so nothing would name them as lost.
		if truncated || len(entries) > a.writer.maxEntries {
			return nil, nil, nil, fmt.Errorf("snapshot HOME archive exceeds entry limit")
		}
		inventories[index] = entries
		if slices.ContainsFunc(entries, func(entry snapshotInventoryEntry) bool {
			return entry.kind == "f" && a.conversation.file(entry.rel)
		}) {
			conversation = &a.conversation
			first = append(first, index)
		} else {
			later = append(later, index)
		}
	}
	return inventories, append(first, later...), conversation, nil
}

// saveRequiredRoot saves one root's agent state and records what did not fit.
func (a *snapshotHomeArchiver) saveRequiredRoot(ctx context.Context, root snapshotArchiveRoot, entries []snapshotInventoryEntry, conversation *snapshotConversation) error {
	plan := planRequiredSnapshotGroups(root, entries, a.limits.fileBytes, conversation)
	a.skipped = append(a.skipped, plan.skipped...)
	a.leftOut = append(a.leftOut, plan.leftOut...)
	a.others[root.logicalName] = plan.others
	a.requiredTooBig = a.requiredTooBig || plan.tooBig
	return a.saveGroups(ctx, root, plan.groups, false, func(group *snapshotHomeGroup, _ string) {
		a.requiredTooBig = true
		// Name every lost file: the group is only a chunk of the listing, not a folder.
		for _, entry := range group.entries {
			if entry.kind == "f" {
				a.skipped = append(a.skipped, snapshotSkippedEntry{Path: snapshotDisplayPath(root.logicalName, entry.rel), Reason: "snapshot budget exhausted", SizeBytes: entry.size})
			}
		}
	})
}

// captureOptional adds ~/keep, attached files, large harness files that are not the conversation
// and the rest of HOME while they fit in archiveBytes.
// It never fails the save: whatever could not be added is recorded as left out. Only a broken
// archive file is an error.
func (a *snapshotHomeArchiver) captureOptional(ctx context.Context, archiveBytes int64) error {
	a.writer.limit = archiveBytes
	// Leave half of the remaining capture time for the upload.
	if deadline, ok := ctx.Deadline(); ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, time.Until(deadline)/2)
		defer cancel()
	}
	important, rest := a.optionalParts()
	for _, part := range important {
		before := len(a.leftOut)
		if err := a.saveOptionalPart(ctx, part); err != nil {
			return err
		}
		for index := before; index < len(a.leftOut); index++ {
			reason := a.leftOut[index].Reason
			a.leftOut[index].Important = reason == snapshotLeftOutTooBig || reason == snapshotLeftOutTooMany
		}
	}
	for _, root := range a.roots {
		if err := a.saveOptionalGroups(ctx, root, a.others[root.logicalName]); err != nil {
			return err
		}
	}
	for _, part := range rest {
		if err := a.saveOptionalPart(ctx, part); err != nil {
			return err
		}
	}
	return nil
}

func (a *snapshotHomeArchiver) saveOptionalPart(ctx context.Context, part snapshotOptionalPart) error {
	entries, truncated, err := a.source.inventory(ctx, part.root, part.scope)
	if err != nil {
		reason := snapshotLeftOutUnreadable
		if len(entries) > 0 {
			reason = snapshotLeftOutPartly
		}
		a.leftOut = append(a.leftOut, snapshotLeftOutEntry{Path: part.label, Reason: reason})
	}
	if truncated {
		a.leftOut = append(a.leftOut, snapshotLeftOutEntry{Path: part.label, Reason: snapshotLeftOutTooMany})
	}
	groups, omitted, leftOut := planOptionalSnapshotGroups(part.root, entries, truncated, a.limits.fileBytes)
	a.skipped = append(a.skipped, omitted...)
	a.leftOut = append(a.leftOut, leftOut...)
	return a.saveOptionalGroups(ctx, part.root, groups)
}

func (a *snapshotHomeArchiver) saveOptionalGroups(ctx context.Context, root snapshotArchiveRoot, groups []*snapshotHomeGroup) error {
	return a.saveGroups(ctx, root, groups, true, func(group *snapshotHomeGroup, reason string) {
		a.leftOut = append(a.leftOut, group.leftOut(reason))
	})
}

type snapshotOptionalPart struct {
	root  snapshotArchiveRoot
	scope snapshotScope
	label string
}

// optionalParts is the order in which optional files get the remaining room: first what the
// agent or a person put there on purpose, then the rest of HOME.
func (a *snapshotHomeArchiver) optionalParts() (important, rest []snapshotOptionalPart) {
	var attachments []snapshotOptionalPart
	for _, root := range a.roots {
		switch root.logicalName {
		case "":
			important = append(important, snapshotOptionalPart{root: root, scope: snapshotScopeKeep, label: "~/" + snapshotKeepDir})
			rest = append(rest, snapshotOptionalPart{root: root, scope: snapshotScopeRest, label: "~"})
		case snapshotRootAttachments:
			attachments = append(attachments, snapshotOptionalPart{root: root, scope: snapshotScopeRest, label: root.path})
		}
	}
	return append(important, attachments...), rest
}

func (a *snapshotHomeArchiver) finish() (string, int64, error) {
	contents := a.writer.raw
	path, err := a.writer.finish()
	if err != nil {
		return "", 0, err
	}
	if _, err := validateSnapshotHomeTar(path, a.limits.fileBytes, a.limits.contentBytes); err != nil {
		_ = os.Remove(path)
		return "", 0, fmt.Errorf("validate generated HOME archive: %w", err)
	}
	return path, contents, nil
}

// saveGroups writes groups in order. A group that does not fit is cut off again and reported
// through drop; the groups after it are still tried. With optional set, a source failure drops
// the groups it affected instead of returning.
func (a *snapshotHomeArchiver) saveGroups(ctx context.Context, root snapshotArchiveRoot, groups []*snapshotHomeGroup, optional bool, drop func(*snapshotHomeGroup, string)) error {
	groups = a.withinReadLimit(groups, drop)
	if len(groups) == 0 {
		return nil
	}
	owner := make(map[string]int)
	var rels []string
	for index, group := range groups {
		for _, entry := range group.entries {
			owner[entry.rel] = index
			rels = append(rels, entry.rel)
		}
	}
	saver := snapshotGroupSaver{archiver: a, groups: groups, optional: optional, drop: drop, open: -1, saved: make([]int, len(groups))}
	streamErr := a.source.stream(ctx, root, rels, optional, func(rel string, header *tar.Header, body io.Reader) error {
		index, planned := owner[rel]
		if !planned {
			return nil
		}
		delete(owner, rel) // A second entry of the same name would make the archive invalid.
		record := &snapshotRecordReader{Reader: body}
		if err := saver.add(index, snapshotArchiveName(root.logicalName, rel), header, record); err != nil {
			return err
		}
		if !optional && a.conversation.owns(rel) && strings.HasSuffix(rel, ".jsonl") && record.read > 0 && record.read == header.Size && record.last != '\n' {
			return fmt.Errorf("%w: incomplete conversation record in %q", errSnapshotHomeChanged, rel)
		}
		return nil
	})
	if errors.Is(streamErr, errSnapshotArchiveWrite) {
		return streamErr
	}
	if streamErr != nil && !optional {
		return streamErr
	}
	if streamErr != nil {
		reason := snapshotLeftOutUnreadable
		if ctx.Err() != nil {
			reason = snapshotLeftOutTime
		}
		return saver.abandonFrom(reason)
	}
	if err := saver.close(); err != nil {
		return err
	}
	if optional {
		saver.reportUnread()
	}
	return nil
}

// withinReadLimit drops groups whose contents would pass the uncompressed limit, so nothing
// is read that could not be kept.
func (a *snapshotHomeArchiver) withinReadLimit(groups []*snapshotHomeGroup, drop func(*snapshotHomeGroup, string)) []*snapshotHomeGroup {
	room := a.limits.contentBytes - a.writer.raw
	kept := make([]*snapshotHomeGroup, 0, len(groups))
	for _, group := range groups {
		if group.bytes > room {
			drop(group, snapshotLeftOutTooBig)
			continue
		}
		room -= group.bytes
		kept = append(kept, group)
	}
	return kept
}

type snapshotGroupSaver struct {
	archiver *snapshotHomeArchiver
	groups   []*snapshotHomeGroup
	optional bool
	drop     func(*snapshotHomeGroup, string)
	open     int  // index of the open group, -1 before the first
	full     bool // the open group did not fit and was cut off
	saved    []int
}

func (s *snapshotGroupSaver) add(index int, name string, header *tar.Header, body io.Reader) error {
	if index != s.open {
		if err := s.close(); err != nil {
			return err
		}
		s.open, s.full = index, false
		s.archiver.writer.begin()
	}
	if s.full {
		return nil
	}
	source := &snapshotSourceReader{reader: body}
	err := s.archiver.writer.add(name, header, source)
	if source.err != nil {
		// The source stopped, not the archive. The half-written file goes with its group.
		if s.optional {
			return s.cutOff(snapshotLeftOutUnreadable)
		}
		return source.err
	}
	if errors.Is(err, errSnapshotArchiveEntries) {
		return s.cutOff(snapshotLeftOutTooMany)
	}
	if errors.Is(err, errSnapshotArchiveFull) {
		return s.cutOff(snapshotLeftOutTooBig)
	}
	if err != nil {
		return fmt.Errorf("%w: %w", errSnapshotArchiveWrite, err)
	}
	if header.Typeflag != tar.TypeDir {
		s.saved[index]++
	}
	return nil
}

func (s *snapshotGroupSaver) cutOff(reason string) error {
	s.full = true
	s.saved[s.open] = -1
	s.drop(s.groups[s.open], reason)
	if err := s.archiver.writer.rollback(); err != nil {
		return fmt.Errorf("%w: %w", errSnapshotArchiveWrite, err)
	}
	return nil
}

func (s *snapshotGroupSaver) close() error {
	if s.open < 0 || s.full {
		return nil
	}
	err := s.archiver.writer.commit()
	if errors.Is(err, errSnapshotArchiveFull) {
		return s.cutOff(snapshotLeftOutTooBig)
	}
	if err != nil {
		return fmt.Errorf("%w: %w", errSnapshotArchiveWrite, err)
	}
	return nil
}

// abandonFrom drops the open group and every later one after the source stopped.
func (s *snapshotGroupSaver) abandonFrom(reason string) error {
	next := max(s.open, 0)
	if s.open >= 0 && s.full {
		next = s.open + 1
	} else if s.open >= 0 {
		if err := s.archiver.writer.rollback(); err != nil {
			return fmt.Errorf("%w: %w", errSnapshotArchiveWrite, err)
		}
	}
	for index := next; index < len(s.groups); index++ {
		s.saved[index] = -1
		s.drop(s.groups[index], reason)
	}
	s.reportUnread()
	return nil
}

// reportUnread records files the source could not deliver from groups that were saved.
func (s *snapshotGroupSaver) reportUnread() {
	for index, group := range s.groups {
		if missing := group.files - s.saved[index]; s.saved[index] >= 0 && missing > 0 {
			s.archiver.leftOut = append(s.archiver.leftOut, snapshotLeftOutEntry{Path: group.label, Reason: snapshotLeftOutPartly, Files: missing})
		}
	}
}

// snapshotSourceReader remembers a read failure, which is the source's fault, so it is not
// mistaken for a failure to write the archive.
type snapshotSourceReader struct {
	reader io.Reader
	err    error
}

func (r *snapshotSourceReader) Read(p []byte) (int, error) {
	if r.reader == nil {
		return 0, io.EOF
	}
	n, err := r.reader.Read(p)
	if err != nil && err != io.EOF {
		r.err = err
	}
	return n, err
}
