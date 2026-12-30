# Own Mac: cap how many processes one chat may run

## Problem

On a person's own Mac every chat runs as its own hidden account, and nothing limits how many processes
one chat starts. macOS allows 2666 per account (`kern.maxprocperuid`) and 4000 in all (`kern.maxproc`),
so one chat that starts processes without end can fill the Mac's process table: the owner's programs
and every other chat are then refused new processes. Chats on own Linux machines already run in a
container with `--pids-limit 8192` (`internal/machine/container.go`, `slotProcessLimit`).

## Research

- The per-chat agent is started by the machine service as the chat's account
  (`accountLauncher.Start`, `agentCommand`), with settings built at every start by
  `slotManager.environment` plus `accountLauncher.Prepare`'s `Env`.
- `main.loadAgentConfig` → `protectControlPlaneCredentials` runs before the agent starts anything;
  `childenv.ClearProcessEnv` empties the environment there, so the value travels through `config`.
- `childenv.HardenProcess` on darwin already sets `RLIMIT_CORE` the same way (precedent).
- XNU's fork refuses a non-root parent once its user's process count exceeds the parent's
  `RLIMIT_NPROC`; children inherit the limit and cannot raise a lowered hard limit.
- The Mac service's environment comes from its launchd definition, which an update rewrites
  (`renewDefinition`), so the override is a root-only file in the state folder, like `docker.json`.

## Checklist

- [x] `childenv.ResolveChatProcessLimit`: default 1024, bad values give the default with a note, clamp to the account's ceiling
- [x] `childenv.LimitChatProcesses` (darwin): set soft and hard `RLIMIT_NPROC`, read back, error when not in place
- [x] Non-darwin: no-op returning 0 (`process_limit_other.go`)
- [x] Agent: `config.ChatProcessLimit` from `SAM_CHAT_PROCESS_LIMIT`; `limitChatProcesses` in standalone mode before hardening; refuse to start on error
- [x] Service: `accountLauncher.processLimitEntry` reads `/opt/sam/state/chat-process-limit` at each chat start, passes the limit, logs it once per start (a warning with a note for a bad, unreadable or lowered value)
- [x] Named refusal (`errChatProcessLimit`) reaches the chat's start error (`TestARefusedProcessLimitIsTheChatsStartError`)
- [x] Tests: resolver table; Linux no-op; service default, file set while asleep reaches the wake, bad and unreadable file; agent start path through `loadAgentConfig` (darwin, run on the Mac)
- [x] Guards deleted once: see PR
- [x] Docs: own-machines guide section, `reference/vm-agent.md` row
- [ ] Mac proof (rb9h's item 7): `ulimit -u` 1024 in a new chat, bounded spawn stops at the cap, liveness of another chat and the service, delete → 0 processes; totals before and at peak
- [x] darwin tests run on the Mac (18:2xZ, ssh user, ad-hoc signed): start path 7/7 PASS; cap test PASS (account 24, limit 34, 10 of 40 sleeps started, then EAGAIN; machine 294 before, ~304 at peak); with the limit call removed both go red

## Acceptance criteria

- A new chat on a Mac runs with `ulimit -u` = `ulimit -Hu` = 1024 by default (darwin test + Mac proof)
- A bad setting gives 1024, never no limit (resolver, service and darwin agent tests)
- A setting above `kern.maxprocperuid` is lowered to it (resolver and darwin agent tests)
- The machine log records each chat's limit at every start (service test)
- Linux agents and own Linux machines are unchanged (Linux test)
