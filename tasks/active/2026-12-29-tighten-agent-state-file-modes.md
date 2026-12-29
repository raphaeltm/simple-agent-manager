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
- [x] Each guard removed once and a test went red, except the 0600 create mode, which the chmod
      right after it already covers. The validator found the event and metrics opens were not
      covered at first; fixed in 163a04e16: `TestNew_CreatesDatabaseAndSideFilesOwnerOnly` in
      `eventstore` and `resourcemon` (umask 022, db/-wal/-shm 0600), and the root fresh-start test
      now opens both stores as `server.New` does. Removing `PrepareSQLite` from `eventstore.New`
      turns its package test and `TestStateFiles_FreshStartKeepsDatabasesAndSideFilesPrivate` red
      ("another account can read events.db", -wal, -shm); the same for `resourcemon.New` and
      metrics.db. The error-report outbox is already held at 0600 by `restrictOutboxFiles` and its
      tests in `reporter_test.go`
- [x] Docs: `reference/vm-agent.md` "Private state files"
- [x] Reviews: go-specialist ADDRESSED (no existing database opened by prepare code, call moved
      into `openServerPersistence`, walk continues past errors, killed-agent restart test);
      security-auditor ADDRESSED (no Critical/High/Medium; LOW shared-folder guard now also on
      the spool folders; LOW lock drop fixed with the above; the third LOW is tracked privately)
- [x] Live on staging2, build 59b2f2eac, one fresh GCP node (2026-12-29), modes read from the
      agent's own "Agent state file modes" line:
  - fresh start (11:36:34Z): state folder 0711, diagnostic folder 0700, error-reports.db and its
    side files 0600, no error; chat 1 answered (11:42:03Z)
  - agent restart (SIGTERM 11:43:46Z, back 11:44:04Z): every state file 0600 (state, callback
    key, events, metrics, error reports, the chat's message database and side files), subfolders
    0700, folder 0711; no permission, denied or open error
  - the same chat did NOT answer a follow-up after the restart: current main does not resume a
    chat after an agent restart; #3351 fixes that. Whichever of #3366 and #3351 merges second
    checks restart-and-resume with both changes
  - a new chat on the same node answered (11:52:04Z); after a second restart (11:54:03Z) its
    message database and side files were 0600
  - 4 error-level log entries since boot, all from a container's model-backend setup, none about
    state files. Node deleted, staging2 released 11:55:35Z
  - What the live line can and cannot show: it is printed right after the agent tightens the
    folder, so it shows modes after a start and after restarts. The mode the event and metrics
    databases are created with and keep during a run, an unprivileged account being refused, and
    an already running node with loose files being upgraded (no in-place binary refresh on
    staging) are shown by tests only. A refused read from a non-root host account is not
    applicable on main: nothing a workspace controls runs as such an account on the host until
    slice 2. It is a merge-blocking item in the slice 2 task file
- [x] Staging MP4: Library `/pr-evidence/3366/` (re-rendered at the final head)
- [ ] PR, CI, CodeRabbit request, merge (CodeRabbit requested 08:20:52Z; it replied with its
      review limit, so it did not review)

## Acceptance criteria

- [x] On a fresh and on an existing node, another account cannot read the agent's databases (state,
  events, metrics, messages), their side files, and cannot list the state folder (root tests).
  Staging shows the modes after a start and two restarts; a refused read is shown by tests only.
- [x] The agent still reads and writes its stores, and keeps what an earlier run stored in the
  state and message databases (root tests); on staging, chats answered before and after
  restarts (a new chat; the same chat resuming is #3351's change).
- [x] Nothing is loosened, no link is followed, and a sticky or root folder is refused (unit tests).
