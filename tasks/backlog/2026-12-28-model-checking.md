# Choose verification depth during feature work

**Draft PR only. Do not mark ready or merge.** Docs-sync change to contributor instructions. No application, deployment, runtime dependency or CI changes.

## Problem and research

Agents can pass tests for individual operations while missing a bad ordering between them. Preserve the existing gates and keep trivial edits cheap.

- Claude and Codex share `.claude/commands/do.md` and specialist definitions through `.agents/skills/` wrappers. Rule 05 reaches Claude at launch. Other harnesses need an explicit route through AGENTS or the supplied command. Spec Kit generates artifacts from templates and its tasks command treats tests as optional. Preserve required regression tests there. Leave generated indexes and historical specs alone.
- [pstack](https://github.com/cursor/plugins/tree/main/pstack) separates design, enforcement, adversarial reproduction and test-first fixes. Its statechart scripts project checked states and report traces. SAM can use TLC directly and keep the original failing configuration intact. [AWS](https://www.cl.cam.ac.uk/teaching/2021/HLog%2BModC/How-Amazon-Web-Services-Uses-Formal-Methods.pdf), [Datadog](https://www.datadoghq.com/blog/engineering/formal-modeling-and-simulation/) and [Antfly](https://antfly.io/research/agent-formal-verification) motivate checking design assumptions separately from executable regressions.
- Rule 69 and the [reservation incident](../archive/2026-09-04-aggregate-workspace-resource-reservations.md) identify a real concurrency risk. Advisory selection can go stale. Test the final guarded workspace INSERT against another start and NodeLifecycle's conditional stop. Keep the claim local to that boundary.
- Java was absent. OpenJDK 17 installed locally. Use a digest-pinned [TLC release](https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0) on demand, with an executable example in the reference itself. No additional launcher or install step for ordinary work.

## Implementation checklist and acceptance

- [ ] Route preflight, /do, delegated and Spec Kit work through the same escalation criteria. Verify cheap label behavior with existing tests and walk through a stateful example.
- [ ] Connect implementation, tests, independent review, compaction and completion to property evidence. Reject incomplete checks and overclaims. Inspect the instruction paths and run agent tooling checks.
- [ ] Model the reservation race. Check safety and conditional progress, introduce a stale decision only in scratch, explain the trace and rerun the original model and relevant Workers tests.
- [ ] Compare launch budgets, check links and run repository quality checks. Record limitations and leave the PR in draft.

## Validation notes

Baseline lint and typecheck passed. Launch budgets before editing were 205.1 KiB for Claude and 25.4 KiB for Codex.
