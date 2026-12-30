# Own Mac walk: settle a released chat's own folder before the walk

## Problem

On an own Mac, the walk for a released chat's files goes through all chats' folders, the released
chats' own folders included (`sweepPass.ownFolders`, `packages/vm-agent/internal/machine/accounts_sweeper.go`).
A folder there that the walk cannot look into keeps every number of that pass waiting, as anywhere
else (fail closed), until the owner removes it. The released chat's own folder is deleted only
after its release ends clear (`deleteSlotDir`, `vacate`), so the walk meets the same folder on every
later pass.

## Context

Found in the round-5 review of #3371 (29 Dec 2026); accepted there because it fails closed and the
number's note says what to remove. Details of the cases are on the project's private review idea.

## Acceptance criteria

- [ ] A folder the walk cannot look into below a released chat's own folder no longer holds other
      numbers once the release itself can deal with it, without weakening fail-closed for folders
      others could have put files in
- [ ] A test drives the case through `fileSweeper.try` and shows the other numbers go free
- [ ] Live check on a test Mac
