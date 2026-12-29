# Own Mac: only running chats get to SAM's socket and the folder of the chats

## Problem

SonarCloud's security rating is red (go:S2612) on every PR that touches two lines from #3293: the broker's
socket on a Mac is `0666` (`run.go`), and the folder of the chats `0711` (`accounts.go`, `mac_docker.go`).
Every account of the Mac can connect to the one and pass through the other. The secret of each chat and the
closed folder of each chat still protect them, so this is a missing layer, not a known hole.

## Findings

- A socket needs write permission to connect. Tried on a rented Mac: a `0600` socket and a `0700` folder with
  a macOS access entry for one account let that account in and refused another one.
- A shared group would lock out chats that go on while SAM updates itself, because a process gets its groups
  when it starts. An entry goes by user, so it works for them at once.
- macOS keeps 128 entries for a file. Up to 1000 chats can sleep on a Mac, so only running chats have one.
- `chmod +a` replaces the whole list, and the Docker switch is a process of its own: changes need a lock
  between processes.
- The service makes a new socket at every start, without entries.
- Found in review: each chat's agent also passes connections from `127.0.0.1` on to the socket
  (`slot_ports.go`), so the closed socket alone kept nobody out. The packet filter now keeps that port to its chat.
- `prepareFolders` removed all entries of the folder (`chmod -N`), which would now lock the chats out.

## Checklist

- [x] `accounts_access.go`: entries added before a chat's first process, removed after its last one
- [x] A chat whose entry cannot be removed is not over: its number is not given out again
- [x] Service start: running chats keep access, others lose theirs, an older Mac is tightened
- [x] The port of a chat that leads to the socket answers only that chat
- [x] Docker's own entry survives while Docker is on, and switching Docker on leaves the chats' entries alone
- [x] At 128 entries a new chat is refused with a readable reason, and nobody loses an entry
- [x] Security page
- Recorded in the PR: the run on the rented Mac, staging, video, reviews

## Acceptance criteria

- [x] Folder `0700`, socket `0600`, entries only for running chats: `TestOnlyRunningChatsOfAMacGetToTheirFolderAndSam`
- [x] Older Mac and running chats: `TestAnUpdatedMacIsClosedAndItsRunningChatsGoOn`
- [x] A leftover entry goes at the service's start: `TestARestartedServiceForgetsChatsThatEnded`
- [x] The limit: `TestAChatThatMacOSHasNoRoomForDoesNotStart`
- [x] An entry that stays: `TestAChatWhoseEntryStaysIsNotOver`, `TestANumberWhoseEntryStaysGoesToNoOtherChat`
- [x] The launcher uses them at the start and end of a chat: `TestAMacChatGetsInWhenItStartsAndIsOutWhenItEnds`
- [x] Docker's switch: `TestSwitchingDockerLeavesTheChatsTheirAccess`, `TestDockerOnARealMac`
- [x] The port: `TestThePacketFilterRulesKeepEachBlockToItsUser`
- [x] Starts at the same time: `TestChatsThatStartTogetherAllGetIn`
- The same on macOS itself, with strangers refused: `TestAccountsOnARealMac` (`onlyRunningChatsGetIn`), run by hand
