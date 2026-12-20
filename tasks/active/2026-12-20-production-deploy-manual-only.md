# Make production deploy manual-only

SAM task 01MAA4TA7HDVQJKG290DAJYHYX, dispatched by task 01M9R5S2AD655MDN47RRP0EBKX (owner of the
production move to an installation service). Plan: idea 01M98WWPM916ASM0TM1J09TFS8.

## Problem

On 2026-12-20 Raphaël moves production (`simple-agent-manager.org`) onto an installation service
(takeover via `install.simple-agent-manager.org`). From then on production updates only when he
approves an update on the service page (decision of 2026-12-08, knowledge DeploymentPreferences).
`.github/workflows/deploy.yml` still deploys automatically after every green `main` CI run
(`workflow_run`), so two deployers would race on production's Pulumi state. The stopgap is to
disable the workflow in GitHub right after the takeover; this change removes the automatic path
properly so the workflow can be re-enabled for manual, audited emergency use.

## Research findings

- `deploy.yml`: `workflow_run` trigger on `CI`; a concurrency expression with a `workflow_run`
  branch; job `validate-automatic-dispatch` (runs `validate-production-dispatch.ts` with
  `TRIGGERING_COMMIT_SHA`); `deploy` job `if:` with an automatic branch; job
  `mark-production-deployment` writes a GitHub deployment marker whose only reader is the
  automatic gate's "tip already deployed" check (`getLatestProductionDeployedSha`).
- `scripts/deploy/validate-production-dispatch.ts`: `validateAutomaticProductionDispatch`,
  `getLatestProductionDeployedSha`, `isProductionDeployMarker` serve only the automatic path.
  `validateProductionDispatch` (manual: exact SHA = current main tip, CI gate or audited
  override, fork waiver) stays.
- Tests pinning the automatic path: `scripts/quality/automatic-production-deploy-queue.test.ts`
  (whole file), `deploy-safety.test.ts` (workflow wiring), `scripts/deploy/installer-engine-workflow.test.ts`
  ("preserves existing automatic production trust checks").
- `github-trigger-audit.test.ts` and `github-app-setup-parity.test.ts` mention `workflow_run` for
  the production trigger audit workflow and SAM's GitHub App webhook events, not the deploy
  trigger: no change needed.
- `github-trigger-production-audit.yml` and `reliability-storage-activation.yml` share the
  `deploy-production` concurrency group: unaffected.
- `release.yml` picks the newest main commit with its own green CI and does not depend on
  deploys: unchanged.
- Docs that describe the automatic deploy: `CLAUDE.md` (Development Approach 5, Deployment,
  Post-Merge monitoring), `/do` Phase 7b (`.claude/commands/do.md`), rule 02 and its full
  reference, rule 14, `.agents/skills/do/SKILL.md`, `.specify/memory/constitution.md`,
  `ci.yml` comments, `check-ci-skip-markers.ts` message, `docs/guides/history-restart.md`, and
  public docs `architecture/overview.md`, `architecture/security.md`,
  `guides/local-development.md`, `guides/self-hosting.mdx`.
- Launch context was ~190 bytes under the 210000-byte ceiling, so doc growth in CLAUDE.md and
  launch rules must stay near zero.

## Checklist

- [x] Remove the `workflow_run` trigger, the automatic concurrency branch,
      `validate-automatic-dispatch` and `mark-production-deployment` from `deploy.yml`
- [x] Simplify the `deploy` job to depend only on the manual validation (no `always()`)
- [x] Remove the automatic gate and deployment-marker reader from `validate-production-dispatch.ts`
- [x] Delete `automatic-production-deploy-queue.test.ts`; port its untrusted-pagination check to
      the manual gate in `deploy-safety.test.ts`
- [x] Add tests: only `workflow_dispatch` triggers deploy.yml; the gate refuses any other event
- [x] Update `installer-engine-workflow.test.ts`
- [x] Prove the new workflow tests discriminating (restore `workflow_run` → red)
- [x] Update CLAUDE.md, `/do` Phase 7b, rules 02/14, full rule 02 reference, Codex do skill,
      constitution, ci.yml comments, history-restart runbook, skip-marker message
- [x] Update public docs (overview, security, local-development, self-hosting)
- [x] `pnpm quality:agent-context-budget --check` passes
- [x] Local reviewers: task-completion-validator PASS, doc-sync-validator ADDRESSED (Phase 7b retry/tag wording, constitution Pulumi wording), security-auditor ADDRESSED (non-empty deploy_sha guard on the deploy job)
- [ ] PR ready, CI green
- [ ] Merge only after the parent task confirms the takeover and "freeze lifted" on
      `maintenance.pr-shepherd`; report back to the parent

## Acceptance criteria

- `deploy.yml` has exactly one trigger, `workflow_dispatch`, and still validates the exact SHA,
  main provenance and CI gate before deploying (deploy-safety tests).
- No dead automatic-path code or tests remain (`grep -r validateAutomaticProductionDispatch`
  returns nothing).
- Docs no longer say a merge deploys production; agents are told to monitor `main` CI and the
  next release.
- Staging: not required (CI workflow, docs and tests only, per the task brief).

## Notes

- Discrimination proof (2026-12-20): with the `workflow_run` trigger restored in deploy.yml,
  `deploy-safety.test.ts > never deploys production on its own` and
  `installer-engine-workflow.test.ts > never deploys from branch pushes, and leaves production
  manual-only` failed; with it removed again both passed.

- The task file was not pushed to `main` first: `main` is under the production takeover freeze.
