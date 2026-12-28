# Choose verification depth during feature work

**Draft PR only. Do not mark ready or merge.** Docs-sync change to contributor instructions. No application, deployment, runtime dependency or CI changes.

## Problem and research

Agents can pass tests for individual operations while missing a bad ordering between them. Preserve the existing gates and keep trivial edits cheap.

- Claude and Codex share `.claude/commands/do.md` and specialist definitions through `.agents/skills/` wrappers. Rule 05 reaches Claude at launch. Other harnesses need an explicit route through AGENTS or the supplied command. Spec Kit generates artifacts from templates and its tasks command treats tests as optional. Preserve required regression tests there. Leave generated indexes and historical specs alone.
- [pstack](https://github.com/cursor/plugins/tree/main/pstack) separates design, enforcement, adversarial reproduction and test-first fixes. Its statechart scripts project checked states and report traces. SAM can use TLC directly and keep the original failing configuration intact. [AWS](https://www.cl.cam.ac.uk/teaching/2021/HLog%2BModC/How-Amazon-Web-Services-Uses-Formal-Methods.pdf), [Datadog](https://www.datadoghq.com/blog/engineering/formal-modeling-and-simulation/) and [Antfly](https://antfly.io/research/agent-formal-verification) motivate checking design assumptions separately from executable regressions.
- Rule 69 and the [reservation incident](../archive/2026-09-04-aggregate-workspace-resource-reservations.md) identify a real concurrency risk. Advisory selection can go stale. Test the final guarded workspace INSERT against another start and NodeLifecycle's conditional stop. Keep the claim local to that boundary.
- Java was absent. OpenJDK 17 installed locally. Use a digest-pinned [TLC release](https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0) on demand, with an executable example in the reference itself. No additional launcher or install step for ordinary work.

## Implementation checklist and acceptance

- [x] Route preflight, /do, delegated and Spec Kit work through the same escalation criteria. Verify cheap label behavior with existing tests and walk through a stateful example.
- [x] Connect implementation, tests, independent review, compaction and completion to property evidence. Reject incomplete checks and overclaims. Inspect the instruction paths and run agent tooling checks.
- [x] Model the reservation race. Check safety and conditional progress, introduce a stale decision only in scratch, explain the trace and rerun the original model and relevant Workers tests.
- [ ] Compare launch budgets, check links and run repository quality checks. Record limitations and leave the PR in draft.

## Validation notes

Baseline lint and typecheck passed. Launch budgets before editing were 205.1 KiB for Claude and 25.4 KiB for Codex. The first routing text overflowed the nested Codex budget by 185 bytes at the API. Removed duplicate startup instructions.

- [Decision guide](../../.agent-instructions/reference/correctness.md) exercised with `wakePhaseLabel` (5 tests) and the warm alarm transition table. Adding two competing starts escalated the same case to [TLC](../../.agent-instructions/reference/workspace-admission.md).
- Ran the documented commands on OpenJDK 17.0.21.1 with the verified v1.8.0 jar. Exit 0, 4 initial, 74 generated, 50 distinct, 0 queued, depth 4. Ignoring existing reservations in scratch produced exit 12 on WithinBudget at 5,000/4,000 mCPU. Rerunning the original passed. Two more scratch controls caught unconditional stop (NoStranding, exit 12) and indefinite waiting without fairness (Resolved, exit 13).
- The documented Workers file passed 20 tests. These check actual local database effects for selected orders. The bounded result assumes atomic statements and fair decisions and says nothing about eventual provisioning.
