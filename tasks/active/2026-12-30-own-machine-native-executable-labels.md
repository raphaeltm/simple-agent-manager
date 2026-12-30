# Preserve native executable labels on own Linux machines

Follow-up to PR #3363 and prerequisite for #3333. A real Fedora 44 enforcing
test showed `sam-tool-update.service` failing with 203/EXEC after Docker's
shared bind relabeled the native executable. Docker and every RPM stayed unchanged.

## Preflight and design

Security-sensitive infrastructure change; no API or Docker transaction changes.
Ordinary slots and the shared-agent warm container currently mount the host
executable itself. Docker documents that `:z` changes the source inode's label:
https://docs.docker.com/engine/storage/bind-mounts/#configure-the-selinux-label

Use a real copy at a separate SAM-owned path, mounted read-only onto the existing
guest path. Retain all confinement options. Native repair uses the installed
policy's final-path context, never a hardcoded type or a policy modification.
Fedora's policy lookup interface: https://fedoraproject.org/wiki/SELinux/matchpathcon

Verification depth was escalated to bounded TLA+ after Go review identified a
copy/relabel/bind interleaving. Copy/replacement share the existing `hardening`
mutex, held through detached ordinary Docker consumption. Warming has a distinct copy and its own mutex; it holds the native lock only during preparation, so downloads cannot block chats or rollback. Fresh-file creation and rename remain
atomic filesystem primitives; no new distributed authority is added.

Maintained model: `internal/machine/testdata/NativeExecutableCopy.{tla,cfg}`.
TLC 2026.12.27.014309, one worker: 698 generated / 338 distinct states, depth 14;
`SafeBind` and eventual `Complete` pass with weak fairness for the finite actions.
Four launches (two ordinary and two warm), two distinct copy paths, one native update and one copy per launch are
modeled. Kernel behavior, process death, filesystem durability and time bounds
are omitted and remain implementation/live test obligations. The early-unlock
control (`HoldThroughBind = FALSE`) violates `SafeBind` at depth 5: prepare slot A,
relabel slot A, publish slot B copy, bind slot A. This does not verify the implementation.

Reproduce with `java -cp <tla2tools.jar> tlc2.TLC -workers 1 -config
packages/vm-agent/internal/machine/testdata/NativeExecutableCopy.cfg
packages/vm-agent/internal/machine/testdata/NativeExecutableCopy.tla` from the
repository root. Run the negative control from a scratch config with only the
boolean changed; keep generated traces out of the repository.

| Event                              | Preconditions                                                        | Durable effect and result                                                  |
| ---------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Ordinary or warm launch            | Trusted native file and directories; copy succeeds                   | Fresh distinct inode is bound; native inode never receives Docker relabel  |
| Concurrent launch/replacement      | Existing hardening lock                                              | Complete old or new executable copy; mounted old inode remains immutable   |
| Startup from old relabeled install | Working native process; policy available                             | Repair only fixed native executable before launches                        |
| Install or upgrade                 | Verified executable staged; final-path policy lookup succeeds        | Label staged inode before publication; failure preserves installed version |
| Rollback                           | Previous inode exists and policy repair succeeds                     | Repaired previous version atomically replaces current                      |
| Unsafe path or repair failure      | Symlink, unsafe ownership/mode, missing policy or failed label write | Refuse operation; no container launch or restart into failed executable    |

An already stopped service whose executable is denied needs installer recovery;
startup code cannot repair a program the kernel refuses to execute.

Completion review found a second interleaving: the trial timer is scheduled
before startup repair. Startup now takes the same native lock so its pinned old
bytes cannot overwrite a completed rollback. The separate maintained model
`NativeRepairRollback.{tla,cfg}` checks one repair and one rollback: TLC generated
9 states / 7 distinct, depth 4, `RollbackWins` and eventual `Complete` pass.
Setting `ProtectRepair = FALSE` violates `RollbackWins` at depth 4 (read failed
version, restore previous, publish stale failed version). A controlled native
repair/rollback test exercises this lock and final executable bytes. This model
omits policy/kernel failures and filesystem durability; those remain test gates.

Guard-removal controls on the prior candidate independently failed behavioral
assertions for both native bind builders, ordinary consume exclusion, warming
responsiveness, raw policy lookup, fresh-inode repair, path substitution refusal,
repair verification, and all four lifecycle policy guards (12 controls). The
isolated mutation checkout is restored after each control; no mutated source is
published. Refresh controls for the startup serialization change before ready.

## Checklist

- [x] Reproduce both ordinary and warm native-binary bind regressions in tests.
- [x] Copy to a fresh trusted executable inode and bind onto unchanged guest path.
- [x] Repair native labels at startup, install, upgrade and rollback.
- [x] Refuse unsafe source/destination paths and label failures.
- [x] Prove guards with discriminating negative controls; run machine/race tests.
- [x] Independent Go, security, test, documentation and completion reviews.
- [x] Open the focused prerequisite PR; request full CI and trusted CodeRabbit review.
- [ ] Pass the complete CI suite on the final candidate.
- [ ] Price and coordinate one bounded enforcing Fedora VM; verify real systemd
      execution before and after ordinary/warm containers, upgrade and rollback.
- [ ] Verify ordinary chat/build/Compose and privileged-host refusal; record and
      review annotated Library video; delete VM and verify remaining zero.
- [ ] Merge only after all gates; integrate current main into #3333 and prove its
      real Update/open-chat/return/refusal acceptance before taking it out of draft.

No live relabel workaround, SELinux disablement, policy weakening or owner-file
changes are allowed. Parent coordinates owner-facing reporting. One routine
bounded VM is covered by standing authorization; repeated/concurrent/long tests
or material additional spend require escalation to the parent.

## CI fixture correction

The ready candidates' machine race suites and all API shards passed. The real
Docker integration refused its executable path. The first generic error did not
identify which component was unsafe. A controlled local build under umask `0002`
produces mode `0775`, so the fixture was normalized to the installer's explicit
`0755`. That alone was insufficient: the next CI diagnostic named `/opt` itself
as writable by other users. The non-SELinux integration now uses root-owned
sticky `/tmp`; enforcing-host proofs retain `/opt` and its native execution
policy. The fixture still checks its complete trusted path before launching. It
never changes host parent permissions or the production guard. Separate `0775`
source and parent refusals retain coverage for group write access even when world
write access is absent. The old and current production entrypoint sets umask
`0022`; `installSelf` explicitly applies mode `0755` to the native executable.

An administrator-customized writable parent can also cause a real machine to
refuse a chat. Installation checks its final executable path before enrollment;
the existing workspace failure path records a later launch refusal. The error
names the precise rejected path and asks its owner to remove group and world
write access; tests assert both. Verify that message on the real chat screen.
The guide states that requirement. SAM does not silently change existing parent folders.
Fresh CI and enforcing-host proof remain required. No test VM was created for
the failed CI candidate; its unused staging hold was released.
