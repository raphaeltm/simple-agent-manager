# Preserve native executable labels on own Linux machines

## Closed on 1 January 2027

Merged as #3412 (https://github.com/raphaeltm/simple-agent-manager/pull/3412) and released in v2026.12.31. The change passed on a real Fedora 44 machine with SELinux
enforcing. Boxes still open below were not ticked in this file; the evidence is in the pull request.
The owner confirmed closing it.

Follow-up to PR #3363 and prerequisite for #3333. A real Fedora 44 enforcing
test showed `sam-tool-update.service` failing with 203/EXEC after Docker's
shared bind relabeled the native executable. Docker and every RPM stayed unchanged.

## Preflight and design

Security-sensitive infrastructure change; no API or Docker transaction changes.
Ordinary slots and the shared-agent warm container currently mount the host
executable itself. Docker documents that `:z` changes the source inode's label:
https://docs.docker.com/engine/storage/bind-mounts/#configure-the-selinux-label

When Docker uses SELinux, use a real copy at a separate SAM-owned path, mounted read-only onto the existing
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

| Event                                                      | Preconditions                                                 | Durable effect and result                                                                |
| ---------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Ordinary or warm SELinux launch                            | Trusted native file and directories; copy succeeds            | Fresh distinct inode is bound; native inode never receives Docker relabel                |
| Ordinary or warm non-SELinux launch                        | Docker reports SELinux off                                    | Existing read-only native bind; no new copy or copy-path refusal                         |
| Concurrent launch/replacement                              | Existing hardening lock                                       | Complete old or new executable copy; mounted old inode remains immutable                 |
| Startup from old relabeled install                         | Working native process; policy available                      | Repair only fixed native executable before launches                                      |
| Install or upgrade                                         | Verified executable staged; final-path policy lookup succeeds | Label staged inode before publication; failure preserves installed version               |
| Rollback                                                   | Previous inode exists and policy repair succeeds              | Repaired previous version atomically replaces current                                    |
| New install, upgrade or SELinux container-copy publication | Unsafe path or repair failure                                 | Refuse new publication; startup and legacy rollback follow the compatibility table below |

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

Twenty-one adapted controls on `f268f9d4c` independently fail behavioral assertions:
source/parent group write checks; ordinary/warm SELinux bind sources; ordinary
consume exclusion; warm responsiveness; raw policy lookup; fresh-inode repair;
path substitution refusal; repair readback; install/upgrade publication guards;
startup/rollback repair attempts; startup/rollback failure continuation;
ordinary/warm non-SELinux compatibility; ordinary/warm SELinux copy guards; and
startup/rollback exclusion. No compile error, missing test or timeout counts.
The isolated checkout was restored and removed; no mutated source was published.

Current local verification passes: complete machine race suite (254.837s), focused
startup/trial and actual launcher/warm compatibility race tests, integration
compilation, Go vet, full Go build, Darwin arm64 test compilation, website lint,
template typecheck, build and all 74 tests. Go, security, test, doc-sync and
task-completion reviewers approve the compatibility correction for readiness;
exact-head full CI, enforcing proof, recovery commands and Library video remain
unchecked gates. The finite ordering models are unchanged and apply to the
guarded SELinux path; repair-failure liveness is covered by the transition table
and production-triggered tests below, not by those earlier models.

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
changes are allowed. Parent coordinates owner-facing reporting. Raphaël was told
about one VM (max 2 h, $0.50) and can stop it; any further VM goes through the
parent first.

## Compatibility review: draft again

The coordinator identified a startup/rollback liveness regression before live
verification. An old updater can install this version without the new path or
label checks. A failed startup repair then ended the service; the same failure
also prevented the previous version's rename after the trial limit. Both Go and
security reviewers agree to keep repair fail-closed while preserving the original
startup and rollback behavior around that optional repair.

| Trigger                              | Repair result | Required observable behavior                                                                  |
| ------------------------------------ | ------------- | --------------------------------------------------------------------------------------------- |
| `run`, valid identity, pending trial | Error         | Log path/error, continue to launcher; do not replace current bytes                            |
| `run`, trial start limit exceeded    | Error         | Log error, perform original previous-version rename, record failed trial, return `errUpdated` |
| `beginTrial`, deadline reached       | Error         | Perform the same rollback and deliver `errUpdated`                                            |
| New install or upgrade               | Error         | Refuse new native publication                                                                 |

The two new regressions first failed against the previous implementation: real
`run` stopped at repair and the real trial deadline never restored the previous
bytes. After the fix, these tests, install/upgrade refusal, the real startup
threshold regression and concurrent startup/rollback ordering pass under the
race detector (1.502s). The existing mutex and atomic publication boundaries are
unchanged; these finite failure transitions need behavioral tests rather than a
new interleaving model. The earlier TLC model covers ordering only and did not
prove repair-failure liveness. A poisoned fallback can still fail execution when
its repair fails; retaining legacy rollback does not guarantee its label is usable.

The coordinator and Go/security reviewers agreed to the smaller compatibility
option: Docker SELinux off retains the old read-only native bind, with no new
copy or copy-path refusal. Docker SELinux on retains guarded separate copies;
both writable and symlinked parents are refused with the exact path and owner
action. New installations continue to validate their destination in either mode.
The parent relayed this SELinux requirement to the owner; it is peer judgment,
not an owner approval or a changed security boundary.

A regression drives actual `Start` and `warmShared` through fake external Docker
and namespace commands, using a writable or symlinked `opt` parent in both modes.
Before the fix, non-SELinux chats/warming refused both paths, and the SELinux
symlink error named no path. After the fix the focused race suite passes (1.478s).
Assertions require both legacy read-only mounts off, no Docker run on unsafe
paths on, no copy directory, and unchanged native bytes. The real integration
fixture is back under `/opt`; its path/label preconditions apply to Docker SELinux
on. Hosted CI must exercise its actual writable ancestor instead of hiding it by
moving the fixture. Full current suite, guard controls and live proof remain gates.

## Native update refusal retries

The coordinator's next review found that native-label publication refusals did
not set the existing trial failure timestamp, causing the same version to be
downloaded on every renewal. Native publication remains refused on unsafe paths
or failed installed-policy lookup whenever the host uses SELinux, independently
of Docker's mode. A correct label alone does not make an unsafe publication path
safe. Both native-label refusal branches now record the attempted version with
the existing six-hour cooldown, as the lock-preservation refusal already does.
The original error and any failure to persist the refusal are both returned.

Actual `update` tests first failed without this record. The writable/symlinked
parent matrix now also forces the host-SELinux repair branch in both admitted
Docker modes. Separate policy failures reach the staged and installed-file
checks. Assertions require one initial download, no second same-version download,
a different version and an expired refusal still attempted, unchanged native and
fallback inodes/bytes, and visible refusal-record failure. The first persistence
test incorrectly expected `os.PathError`; atomic rename returns `os.LinkError`,
so the assertion was corrected to observe that actual filesystem error.
The focused race suite passes (2.007s), as does the full machine race suite
(236.564s). All 23 adapted guard-removal/reversal controls fail at named
behavioral assertions, including independent refusal-record removal at each
native-label check. The isolated mutation checkout was restored and removed.
Current Go vet, full build, Darwin arm64 test compilation, integration compilation
(0.006s), website build and formatting checks pass. Go, security, test, doc-sync
and completion reviewers approve this delta. The coordinator read all changed
runtime files at `68eded29c` and has no open code objection; this is source review,
not live acceptance.

Live recovery must follow the guide on the same enrolled staging machine: manually
poison only the disposable SAM executable label, restart the actual service and
observe `203/EXEC`, then reinstall from a freshly downloaded verified binary with
no new join code. Verify installed-policy label, running service, renewed heartbeat
and the same SAM machine identity, followed by another reply in its original chat.
The coordinator requested the complete guide procedure before staging so the
recorded run tests those same instructions. The coordinator then identified a
smaller existing path: stop the service and run the installation's normal
`install.sh` with the nonsecret `recovery` placeholder. This retains architecture
detection, the deployed release and the machine-lock compatibility check; the
hand-picked binary procedure omitted that wrapper check and depended on an
undocumented checksum handoff. Security and Go reviewers approved reusing the
existing installer without changing it. The guide requires the installation to
contain this fix and the saved registration to remain intact. The helper runs
those same commands and independently checks candidate digest/release, unchanged
identity and machine lock, native policy, stable service and a fresh enforcing AVC.
The guide Bash parses; website build, formatting and inspected desktop/phone
captures pass. This does not claim that recovery has run successfully.

CI run 52786617719 on `cacb2229be3112466807fdef35538a8c10ad3005`
finished with all code jobs passing, including VM Agent Test and real Docker
integration. Its remaining failed gate is the missing annotated staging video
(and the aggregate that includes it). No server has been rented for this
candidate; enforcing proof and annotated Library video remain blocking gates.
The following guide-only commit still needs its own current-head CI reconciliation.

## CI fixture correction history

The ready candidates' machine race suites and all API shards passed. The real
Docker integration refused its executable path. The first generic error did not
identify which component was unsafe. A controlled local build under umask `0002`
produces mode `0775`, so the fixture was normalized to the installer's explicit
`0755`. That alone was insufficient: the next CI diagnostic named `/opt` itself
as writable by other users. A brief fixture-only candidate moved non-SELinux
integration to `/tmp`; compatibility review correctly rejected hiding the real
parent. The integration again uses `/opt` in both modes. Docker SELinux on checks
the complete trusted path and native policy; off uses the legacy read-only bind.
It never changes host parent permissions or bypasses a new copy guard. Separate `0775`
source and parent refusals retain coverage for group write access even when world
write access is absent. The old and current production entrypoint sets umask
`0022`; `installSelf` explicitly applies mode `0755` to the native executable.

With Docker SELinux on, an administrator-customized writable or symlinked parent
can cause a real machine to refuse a chat. Installation checks its final executable path before enrollment;
the existing workspace failure path records a later launch refusal. The error
names the precise rejected path and asks its owner to remove group and world
write access; tests assert both. Verify that message on the real chat screen.
The guide states that requirement. SAM does not silently change existing parent folders.
Fresh CI and enforcing-host proof remain required. No test VM was created for
the failed CI candidate; its unused staging hold was released.
