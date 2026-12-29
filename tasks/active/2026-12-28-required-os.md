# Require an operating system for a run

Cross-component, public surface, business logic, UI and docs. A local tsx probe confirmed
normalizeResourceRequirements drops requiredOs. Keep the existing JSON contract, using
one optional field, no infrastructure, limits or new storage. Windows is future work.

ResourceRequirementsInput → API resource schemas → reserved-task-submission-intent
→ scheduler-core resource-requirements-input → placement-resolver → task-runner
node-steps → workspace-placement. Keep ownership and the existing atomic reservation.
This is a finite decision table over stable enrollment facts and saved intent. No new
race, lease, capacity accounting or independent writer.

| Event                   | Guard                                      | Outcome                                                                              |
| ----------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------ |
| Save defaults or submit | omitted                                    | inherit task, trigger, skill, profile, project, then unrestricted                    |
| Submit                  | explicit any                               | clear inherited OS only                                                              |
| Submit                  | unsupported value                          | reject before scheduling                                                             |
| Select or retry         | macOS                                      | only own eligible Darwin machine, fail clearly if unavailable, never provision Linux |
| Select or retry         | Linux                                      | Linux machines or managed Linux, never Darwin                                        |
| Instant                 | macOS                                      | reject incompatible selection                                                        |
| Resume or replace       | stored reservation                         | keep OS and original provenance                                                      |
| Reserve                 | wrong OS or unknown for a specific request | no reservation                                                                       |

## Implementation checklist

- [x] Resolve, validate and persist the OS through the resource chain and API.
- [x] Expose the field in chat and all resource editors and check mobile and desktop.
- [x] Enforce selection and reservation, including fallback and restart behavior.
- [x] Test cross-boundary behavior, update guides, review and verify local integration.
- [ ] Verify on staging, attach the recording and reconcile CI and reviews.

The first SQLite run incorrectly accepted five mismatched or unknown operating systems.
The same tests now pass. Submission tests use a mixed pool with a Mac and active cloud
offers, task CPU and a skill overriding project Linux. Runner tests register a Mac and
Linux machine via the API, simulating only the tunnel and hardware. Trigger and wake tests
check the winning layer and saved OS after a project default changes.

Review caught two entry points where a draft could have only a profile hint. Route and
mission alarm tests now cover profile and skill resolution before first dispatch, and a
rerun keeps its saved OS even if the profile was removed. Deployment restarts without a
manifest keep project sizing and ignore task OS. Playwright checked the request bodies
from chat, project, profile, wizard, skill and trigger editors on phone and desktop.

## Review checks

- When project details load late, quick start waits for the OS. An Instant launch failure
  retains its original OS and source on both chat and task submission.
- Mission dispatch saves even shadowed requirements. A permanent profile, plan or OS refusal
  records failure only if the task is still unclaimed. Test with one slot and valid work
  behind it. Each refused row exits the existing bounded slice. Transient errors can retry.
- The previous plan reader rejected all three version 2 OS plans in a compatibility probe.
  Sizing alone still round-trips through version 1. In-flight alarms also require a compatible
  runner during recovery. See the rollout guidance in architecture/overview.md.
