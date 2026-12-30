package machine

import "time"

// The Mac's launcher holds back the clean-up of a full disk while a walk runs (discarding).
var _ walkWaiter = accountLauncher{}

// waitsOnWalk says whether the deletion of a workspace waits for the walk for files of released
// numbers, and has done so for less than the list of folders open to everybody may take
// (inventoryTimeout): the clean-up of a full disk gives up no other sleeping chat meanwhile (tidy).
// The wait counts from the earlier of when the release first asked for the walk and when its number
// began to wait. After a restart of the service no release has asked yet, and the number's note
// alone says it waits for a walk that was getting further. A list that keeps failing and starting
// over therefore holds the clean-up back for that bound at most; a deletion that fails after its
// walk found the number clear asks for a new walk, which starts the bound again. A number whose walk
// was asked for stays wanted until a walk finds it clear or the number retires, so one whose walk
// left a file it could not remove holds the clean-up back too, for the same bound at most; one that
// never reached the walk, such as one with a mount the clear cannot undo, holds back nothing by
// itself. A restart before a try has written the note, or after one that got no further, loses the
// hold until the next try asks for the walk again; meanwhile stuckDiscards bounds what goes.
func (a accountLauncher) waitsOnWalk(workspaceID string, now time.Time) bool {
	number, err := a.number(a.layout.SlotDir(workspaceID))
	if err != nil {
		return false
	}
	since := files.wantedSince(number)
	if note, ok := readNote(a.layout.clearing(number)); ok && (note.Since.Before(since) || since.IsZero() && note.Soon) {
		since = note.Since
	}
	return now.Sub(since) < inventoryTimeout // zero, when nothing says it waits, is past the bound
}
