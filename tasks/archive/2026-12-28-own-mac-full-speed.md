# Chats on a person's own Mac run at the Mac's full speed

## Problem

Raphaël wants iPhone and Mac development in SAM to be "as smooth and efficient" as possible, "with zero,
zero performance implications" for Xcode. On a rented Mac (M2 Pro, 10 cores, 16 GB, macOS 27.3, Xcode 27.0)
the first build of a real iPhone app took 208 seconds in an account started the way SAM starts a chat.

## Findings

- `launchdService.Definition` (`packages/vm-agent/internal/machine/service.go`) had no `ProcessType`. Apple's
  `launchd.plist` manual: without it "the system will apply light resource limits to the job, throttling its
  CPU usage and I/O bandwidth". `Interactive` applies none. The limit counts for all that the job starts.
- Same Mac, same app, new account each time: 208 and 199 seconds without the key, 145 and 139 with it.
- The same build by the signed-in user in a terminal: 75 to 80 seconds. The rest of the difference is not the limit;
  it is measured in idea `01MAX4AMHCEDBXZJECR2ZBE27C`.
- Two chats building at once take twice as long each. The processor is the limit, not memory.
- A machine updates only its program (`trial.go`), so Macs that joined earlier keep the old definition.
- systemd has no such limit for a service, so Linux does not change.

## Checklist

- [x] The service definition on a Mac has `ProcessType` `Interactive`
- [x] An updated machine renews its definition; launchd reads it at the Mac's next restart
- [x] Unit tests for both
- [x] Help page: a Mac that was added earlier needs one restart
- [x] The real Mac test puts an earlier definition in place and checks that the update renews it
- Recorded in the PR: reviews, the measurement with a real SAM chat on the Mac, and its video

## Acceptance criteria

- [x] The definition names `Interactive`: `TestTheMacServiceRunsAtFullSpeed`
- [x] An old definition is replaced, a current one is left alone, and none is made where no service is
      installed: `TestAnUpdateRenewsTheServiceDefinition`
- [ ] The update itself calls it: `TestServiceOnARealMac`, run on a rented Mac
- Shown in the PR: the same build inside a real SAM chat on a Mac that joined staging
