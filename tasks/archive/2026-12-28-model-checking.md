# Choose verification depth during feature work

Docs-sync change to contributor instructions. No application, deployment, runtime dependency or CI changes. The owner authorized merging after the independent cost and reliability reviews.

## Problem and research

Agents can pass tests for individual operations while missing a bad ordering between them. Preserve the existing gates and keep trivial edits cheap.

- Claude and Codex share `.claude/commands/do.md` and specialist definitions through `.agents/skills/` wrappers. Rule 05 reaches Claude at launch. Other harnesses need an explicit route through AGENTS or the supplied command. Spec Kit generates artifacts from templates and its tasks command treats tests as optional. Preserve required regression tests there. Leave generated indexes and historical specs alone.
- [pstack](https://github.com/cursor/plugins/tree/main/pstack) separates decisions across skills. Take ownership boundaries from architect, structural enforcement from correct, independent reproductions from interrogate and failing-first regressions from tdd. Its [statechart scripts](https://github.com/cursor/plugins/tree/main/pstack/skills/statechart/scripts) run TLC and project the graph into labeled stories. Keep the original TLC verdict and project only the counterexample here. This avoids extra runtimes, chart generation and modified diagnostic reruns.
- [AWS](https://www.cl.cam.ac.uk/teaching/2021/HLog%2BModC/How-Amazon-Web-Services-Uses-Formal-Methods.pdf) connects design invariants to local assertions. [Datadog](https://www.datadoghq.com/blog/engineering/formal-modeling-and-simulation/) combines modeling with simulation and failure testing. [Antfly](https://antfly.io/research/agent-formal-verification) has agents document assumptions and reproduce findings in code. Keep both design and implementation evidence.
- Rule 69 and the [reservation incident](../archive/2026-09-04-aggregate-workspace-resource-reservations.md) identify a real concurrency risk. Advisory selection can go stale. Test the final guarded workspace INSERT against another start and NodeLifecycle's conditional stop. Keep the claim local to that boundary.
- Java was absent. OpenJDK 17 installed locally. Use a digest-pinned [TLC release](https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0) on demand, with an executable example in the reference itself. No additional launcher or install step for ordinary work.

## Implementation checklist and acceptance

- [x] Route preflight, /do, delegated and Spec Kit work through the same escalation criteria. Verify cheap label behavior with existing tests and walk through a stateful example.
- [x] Connect implementation, tests, independent review, compaction and completion to property evidence. Reject incomplete checks and overclaims. Inspect the instruction paths and run agent tooling checks.
- [x] Model the reservation race. Check safety and conditional progress, introduce a stale decision only in scratch, explain the trace and rerun the original model and relevant Workers tests.
- [x] Compare launch budgets, check links and run repository quality checks. Record limitations for review.
- [x] Clarify the stopping point for callers of unchanged atomic operations. Keep borderline requests for more modeling advisory and schedule a two-week review.

## Validation notes

Baseline lint and typecheck passed. Launch budgets before editing were 205.1 KiB for Claude and 25.4 KiB for Codex. The first routing text overflowed the nested Codex budget by 185 bytes at the API. Removed duplicate startup instructions.

- [Decision guide](../../.agent-instructions/reference/correctness.md) exercised with `wakePhaseLabel` (5 tests) and the warm alarm transition table. Adding two competing starts escalated the same case to [TLC](../../.agent-instructions/reference/workspace-admission.md).
- Ran the documented commands on OpenJDK 17.0.21.1 with the verified v1.8.0 jar. Exit 0, 4 initial, 74 generated, 50 distinct, 0 queued, depth 4. Ignoring existing reservations in scratch produced exit 12 on WithinBudget at 5,000/4,000 mCPU. Rerunning the original passed. Two more scratch controls caught unconditional stop (NoStranding, exit 12) and indefinite waiting without fairness (Resolved, exit 13).
- The documented Workers file passed 20 tests. These check actual local database effects for selected orders. The bounded result assumes atomic statements and fair decisions and says nothing about eventual provisioning.
- Launch checks passed at 204.9 KiB for Claude and 25.2 KiB for Codex including checks of nested budgets. The agent tooling suite passed 152 tests. Skill references, local links, format ratchet, build, typecheck and lint passed. See [PR #3325](https://github.com/raphaeltm/simple-agent-manager/pull/3325) for review and full-suite status.
- After the draft, Codex recommended making the stopping point explicit. Fable 5.2 identified the incentive to over-model when reviewers can block on depth alone. Check C keeps unsupported claims and unverified criteria blocking. A one-time review scheduled for 11 January 2027 will compare real cases, time, available usage data and defects caught. No automatic gate change.
- The task-completion review clarified the preflight wording. The documentation review found that Spec Kit analysis could miss linked models, so both analysis and task generation now follow them. The test reviewer independently reproduced the trace and checked a reject-all control against NoLostFit. No production changes.
