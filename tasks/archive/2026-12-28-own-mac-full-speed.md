# Chats on a person's own Mac run at the Mac's full speed

## Problem

Raphaël wants iPhone and Mac development in SAM to be "as smooth and efficient" as possible, "with zero,
zero performance implications" for Xcode. On a rented Mac (M2 Pro, 10 cores, 16 GB, macOS 27.3, Xcode 27.0)
the first build of a real iPhone app took 208 seconds in an account started the way SAM starts a chat.

## Findings

- `launchdService.Definition` (`packages/vm-agent/internal/machine/service.go`) had no `ProcessType`. Apple's
  `launchd.plist` manual: without it "the system will apply light resource limits to the job, throttling its
  CPU usage and I/O bandwidth". `Interactive` applies none. The limit counts for all that the job starts.
- Same Mac, same app, new account each time, next to a simulator that was just started: 208 and 199 seconds
  without the key, 145 and 139 with it. Without a simulator: 61 and 61 seconds without the key, 58 and 58 with it.
  So the limit costs little when a build has the Mac to itself, and much when something else wants the processor.
- The same build by the signed-in user in a terminal: 75 to 80 seconds. The rest of the difference is not the limit
  but the simulator (below). Measurements: idea `01MAX4AMHCEDBXZJECR2ZBE27C`.
- The larger part is the order: the same first build takes 59 seconds when no simulator is running, and 136 next to a simulator that was just
  started for the first time: a new one keeps the processor busy for a minute or more. The account and the way
  the chat is started cost nothing. So agents have to know the better order; nothing told them that they work on
  a person's own Mac at all.
- Two chats that build at once take 100 seconds each without simulators. The processor is the limit, not memory.
- A machine updates only its program (`trial.go`), so Macs that joined earlier keep the old definition.
- systemd has no such limit for a service, so Linux does not change.

## Checklist

- [x] The service definition on a Mac has `ProcessType` `Interactive`
- [x] An updated machine renews its definition; launchd reads it at the Mac's next restart
- [x] Unit tests for both
- [x] Help page: a Mac that was added earlier needs one restart
- [x] `get_instructions` tells an agent on a person's own Mac what is different there (`mac-instructions.ts`)
- [x] The real Mac test puts an earlier definition in place and checks that the update renews it
- Recorded in the PR: reviews, the measurement with a real SAM chat on the Mac, and its video

## Acceptance criteria

- [x] The definition names `Interactive`: `TestTheMacServiceRunsAtFullSpeed`
- [x] An old definition is replaced, a current one is left alone, and none is made where no service is
      installed: `TestAnUpdateRenewsTheServiceDefinition`
- [x] The update itself calls it: `TestServiceOnARealMac`, run on a rented Mac
- [x] Only an agent on a person's own Mac gets the text, and unreadable data never blocks the answer:
      `mcp-instruction-mac.test.ts`
- Shown in the PR: the same build inside a real SAM chat on a Mac that joined staging
