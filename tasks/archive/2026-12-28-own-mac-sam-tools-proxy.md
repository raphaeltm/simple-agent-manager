# SAM tools through a local address on own Macs

## Problem

On a person's own Linux machine and on rented VMs, the coding agent reaches SAM tools through a
local address and never holds a SAM credential (#3329, #3336). Own Macs still hand the agent its
token. This slice gives own Macs the same design (idea `01MAXAHEFM7GTP8V7VBYKQZ26A`).

## Research findings

- On a Mac each chat's workspace runs as its own hidden macOS account (`accountLauncher`,
  `packages/vm-agent/internal/machine/accounts.go`). The accounts share the machine's network; there
  is no per-workspace network namespace to open a listener in, which is why the Linux slice left
  Macs on the direct configuration (`errNoSlotNetwork`).
- The machine service already loads a packet filter anchor for the cloud-metadata rule
  (`com.apple/org.simple-agent-manager`). pf can match a TCP socket's owning user.
- The shared proxy accepts a listener hook (`samtools.Config.Listen`); the Mac adds only a caller
  check to it (`samtools.Config.Admit`).
- Staging data: at most 3 agent sessions per workspace (657 workspaces with 1, 5 with 2, 3 with 3).
  8 ports per workspace leaves headroom.
- macOS hands out ephemeral ports from 49152. SAM's chat agent ports are 18200–20199.

## Design

- Each account number `n` has a block of 8 ports, `40000 + 8n` to `40000 + 8n + 7`. The 1000
  account numbers fill 40000–47999; ports 48000–48007 are the check's own.
- pf rules on `lo0` keep a block's port to its account's user (outbound) and to root listeners
  (inbound), only for blocks a workspace has, plus 48000–48007. They load at start, when a number is given
  out (before its account runs anything) and when a workspace is deleted.
- Root binds every port of a block before the account's user runs anything and holds them while the
  workspace exists, asleep included (a woken workspace adopts the block); listeners borrow a held
  port. Every block is taken first when the service starts, and again at every check.
- Before a listener opens, and on a timer (15 s default, `SAM_TOOLS_FILTER_CHECK_INTERVAL`), the
  service checks that the filter is enabled, the rules are loaded, and a real connection to its own
  port as its own user succeeds and as another refused. If not, every listener closes and the reason
  is recorded in the node's error log.
- A port another program holds is retried at every check and recorded on both sides.
- A chat that finds no free port in its block, or a machine whose filter is off, gets no SAM tools
  and a recorded reason; it never gets the token.

## Implementation checklist

- [x] `accounts_sam_tools.go`: port blocks, filter rules, rule load, guard with a real connection check
- [x] `sam_tools_ports.go`: held ports, borrowed listeners, hold at slot start, release at deletion
- [x] `sam_tools_guard.go`: guard on settle, close on failure, node error reports
- [x] `sam_tools.go`, `slots.go`, `slots_settle.go`: wire holds, guard and reasons; remove `errNoSlotNetwork`
- [x] Uninstall flushes both anchors
- [x] Tests: block port and stand-in, hold before start, ninth chat withheld with a reason, taken port
      skipped and reclaimed, filter missing closes and recovers, number reuse, service restart, rules text
- [x] Bare probe on the Mac: by-user matching on loopback works as the design needs (all five checks passed, 2026-12-28 14:33Z)
- [x] Docs: `security.md` (own-Mac section), `webhook-triggers.md`, `reference/vm-agent.md`,
      `own-machines.md`, `admin-settings.md`, env-reference skill, rule 34
- [x] Review fixes: sleep/wake adoption and hand-back, hold idle and sleeping blocks at start,
      dedicated check port and users, checks serialized and not cancelled by the request, claim skips
      a number whose ports are in use, holder named on both sides, rules only for given-out blocks,
      could-not-hold recorded apart from held-by-another; second security review: check ports a range, failed load retried at each check, claim falls back to a squatted number, holds before the network, checks start at once, holder lookups after holding (tests for each, each guard removed once and
      its test seen failing)
- [x] Test review fixes: tests run below Linux's ephemeral ports (a port base variable set by the
      tests); Mac tests for a new chat avoiding a stopped chat's port, a chat keeping its address,
      a restart reopening nothing while the filter is missing, a removed Mac reopening nothing, the
      check holding a sleeping block again, the service's startup steps (`begin`), the real check
      loading missing rules again and naming an account with a reserved user id; the ninth chat's
      message fixed; an owner's listener on `::1` keeps its number; the holder's side gets its
      recovery entry (each guard removed once and its test seen failing)
- [x] Reserved listener group: SAM's listeners carry group 6204 and the filter requires it (a third
      rule per block); the service takes the group before any listener opens and the check fails
      closed without it; a Mac group with id 6204 keeps the rules off with a recorded reason; every
      process the service starts as an account runs with that account's group alone (unit test at
      `as`, and a source check that nothing else chooses a process's user); each guard removed once
      and its test seen failing
- [x] Chat stand-in check: on a Mac each chat's listener refuses (401, nothing forwarded) a request
      whose bearer value is not that chat's own stand-in, compared in constant time, and records the
      first refusal of each kind; the coding agent presents the stand-in (no SAM credential); an own
      Linux machine's listener is unchanged (the namespace decides). No chat used the Mac listener
      before this, so there is no older configuration to keep working. Tests: missing, empty, other
      scheme, another chat's, made-up, real token and longer value refused, own served; container
      control; each guard removed once and its test seen failing
- [x] Webhook claims from a Mac chat are redeemed with the chat's stand-in (`session_host_sam_tools.go`;
      tests `TestAMacWebhookClaimIsRedeemedWithTheChatsStandIn` for the machine side and
      `TestSamToolsProxy_AnEntryAlreadyProxiedOutsideThisAgentIsUsedAsItIs` for the agent side)
- [x] A Mac slot whose agent an earlier service started (it marks LocalSamTools but drops the
      stand-in) keeps the direct configuration until its next start (`Slot.CallerCheckReady`); tests for
      the Mac case and a container control, each guard removed once and its test seen failing
      (security review round 4, MEDIUM)
- [x] `machine docker on` rewriting the SAM tools rules from the CLI (security review round 4, LOW):
      deferred to `tasks/backlog/2026-12-29-mac-docker-on-leaves-sam-tools-rules-to-the-service.md`
- [x] Free-block check binds each port as root with the hold's socket options, without listening
      (`samToolsBlockFree`, `bindProbe`); tests for no connection accepted, agreement with the hold
      and a TIME_WAIT port counted free, each guard removed once and its test seen failing
- [x] Live (head `ca7d90307`): with only the owner rule removed, another account reached the port and
      got 401 three times, the refusals were recorded, and the next check closed the listeners and
      reopened them after loading the rule again; the chat's own account got 401 without its stand-in
      and 200 with it
- [x] Live proof on the Mac (staging, head `ca7d90307`, Developer mode off): another account is
      refused (10 new-account runs, 7,449,876 attempts, 0 connected; two deletions under load,
      1,077,262 and 4,507,746 attempts, 0 connected); rules removed closes the listeners and the next
      check brings them back; service restart (rules before the first listener), sleep and resume
      twice, automatic update to the new release; the owner's listener on an unallocated port of the
      range stays reachable; wildcard listeners of another account on `0.0.0.0` and `[::]` accept
      nothing and the chats still get their blocks; the group requirement proven live with a control;
      27 account processes show no group 6204
- [x] Live re-checks on head `8f77055e7` (staging, Developer mode off): the Mac updated itself from
      `main`'s release to this head with a chat running; that workspace (started by `main`) kept the
      direct configuration and a session added after the update took the direct path; in fresh
      workspaces another account got 000, the chat's own account 401 without its stand-in and 200 with
      it, `[::1]` and the LAN address were refused; after a service restart the listener was back in
      4 s with the same results; through the workspace port URL the SAM tools port got 403 and was
      recorded while a control port got 200, with the block's filter counters unchanged; a new account
      claimed under load (905,853 attempts, 0 connected)
- [x] Not run live (covered by tests): a port taken during a service restart
      (`TestAMacChatThatTakesItsPortDuringARestartGetsItsToolsBackByItself`)
- [ ] Mac left clean (no SAM accounts, files, launch daemon or enrolment): after the merge, before
      the owner's slot ends; confirmed to the owner and the coordinator

## Acceptance criteria

- [x] A chat on an own Mac receives a local address and a stand-in; the real token stays with the
      machine service (unit test + live presence check)
- [x] No listener is open while the filter rules are not in force (unit test + live)
- [x] Another account cannot reach a chat's listener (live)
- [x] A Mac chat's listener serves only that chat's own stand-in (unit test + live control)
- [x] A chat that cannot get SAM tools safely starts without them and the reason is recorded (unit test)
- [x] Restart and stop/resume keep SAM tools working (unit test + live)
