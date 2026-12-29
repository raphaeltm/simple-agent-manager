# Tighten agent state file modes

SAM task `01MAZ6XP1ND2393HN2B7GKEY84`; review finding on the rootless Docker work (idea
`01M4ER0YBMJ03NN592BYBY6VSR`, details on the idea, not in this public file). Lands before the
slice 2 PR (`sam/rootless-devcontainer-cli-user`), as the coordinator decided on 2026-12-29.

## Problem

The VM agent's state folder and its SQLite databases were not consistently private on rented VMs:
the folder is created by cloud-init with the default mode, and SQLite creates a database and its
side files with the default mode unless the database file already exists with a stricter one.

## Research findings

- SQLite (modernc 1.64.0) creates `-wal` and `-shm` with the database file's mode: 0644 when it
  creates the database itself under umask 022, 0600 when the file was pre-created 0600 (probe run
  locally, now `TestPrepareSQLite_SideFilesSQLiteCreatesLaterArePrivate`).
- Five SQLite open sites: `persistence.Open`, `errorreport.openOutbox`, `eventstore.New`,
  `resourcemon.New`, `server.openSQLiteDB` (message databases).
- Other writers in the folder already use 0600 files and 0700 folders (bootstrap state, callback
  key, spools, agent copies).
- The devcontainer image cache inside the folder must stay passable for the Docker user on
  rootless nodes, so the folder keeps its search bits (0711), not 0700.
- Own machines keep each chat's state in 0700 folders (`internal/machine/layout.go`,
  `accounts.go`), so the change only ever leaves their modes as they are.
- Every agent mode (workspace, deployment, standalone) builds its server with `server.New`, which
  opens the state store through `openServerPersistence`, so one call there covers them all and is
  reached by the root tests the same way.

## Implementation checklist

- [x] `internal/statefiles`: `PrepareSQLite` (create 0600, no links, tighten leftover side
      files), `Secure` (folder loses group/other read and write; top-level files owner-only;
      named private trees owner-only; never loosens; refuses a sticky or root folder), `Modes`
- [x] `PrepareSQLite` before each of the five SQLite opens
- [x] `secureStateFolder` (`internal/server/state_files.go`) at every agent start, called from `openServerPersistence` so every agent mode runs it, logging the resulting modes
- [x] Unit tests (statefiles) and root tests through `openServerPersistence` and
      `openSQLiteDB`: fresh start, and restart after an earlier agent was killed with loose
      databases and spool folders; another account cannot read
      databases, side files or message databases, or list the folder; owner-path controls
- [x] CI root step runs `TestStateFiles_`
- [x] Each guard removed once: all tests went red except the 0600 create mode, which the chmod
      right after it already covers
- [x] Docs: `reference/vm-agent.md` "Private state files"
- [x] Reviews: go-specialist ADDRESSED (no existing database opened by prepare code, call moved
      into `openServerPersistence`, walk continues past errors, killed-agent restart test);
      security-auditor ADDRESSED (no Critical/High/Medium; LOW shared-folder guard now also on
      the spool folders; LOW lock drop fixed with the above; the third LOW is tracked privately)
- [ ] Live: one staging node, chat starts and answers, agent restart, chat answers again, modes
      read from the agent log
- [ ] PR, CI, CodeRabbit request, staging MP4, merge

## Acceptance criteria

- On a fresh and on an existing node, another account cannot read the agent's databases, their
  side files or the message databases, and cannot list the state folder (root tests; staging).
- The agent still reads and writes its stores, and keeps what an earlier run stored (root tests;
  staging chat across an agent restart).
- Nothing is loosened, no link is followed, and a shared folder is refused (unit tests).
