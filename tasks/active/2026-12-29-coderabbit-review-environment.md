# CodeRabbit review Environment

## Request

Add `environment: coderabbit-review` to the request job. The owner configures its
main-only deployment branch rule and `CODERABBIT_REVIEW_PAT` secret manually.
Keep the workflow's PR-number interface and remaining behavior unchanged.

## Research and preflight

- Classification: security-sensitive-change, docs-sync-change.
- `.github/workflows/coderabbit-bot-review.yml` is the only secret reader. Its
  dispatch accepts a PR number and checks OPEN state without checking its base.
- Repository-wide search found no workflow-content tests or quality checks to
  update, and no public-site documentation describing this token.
- Update rule 25 to name the owner-configured Environment and retain main dispatch.
- GitHub's current environment-management, deployments and secrets references
  document automatic Environment creation, secret precedence and ref rules.
- Verification depth: static YAML comparison, existing credential-safety checks
  and independent review. No application state transition or interleaving changes.

## Checklist and acceptance criteria

- [x] Confirm a single reader; stop if another workflow reads the secret.
- [x] Add the exact Environment name with no other workflow behavior changes.
- [x] Sync affected documentation and search for workflow-content checks.
- [x] Validate YAML and credential-safety checks; run relevant quality checks.
- [x] Complete local specialist review and record it in the PR.
- [ ] Complete CI except the explicitly held staging evidence gate.
- [ ] Request CodeRabbit from main and record its outcome.
- [ ] Report PR, checked facts, owner clicks and remaining work to coordinator.
- [ ] Await coordinator reply before any merge; do not reserve staging.

No settings, secrets, Environments or rulesets may be read or changed. No token
readback or testing. No production changes or force pushes. Keep this record
active until completion is confirmed.

## Local validation

- YAML parsed successfully; deleting the Environment line yields byte-identical
  main workflow and an equal parsed object. Trigger, input, steps and secret
  consumer are unchanged.
- `quality:no-secret-readback`: 378 files, zero findings.
- `quality:agent-context-budget --check`: passed after keeping rule 25 concise.
- Credential-safety and agent-instruction tests: 2 files, 272 tests passed.
- Changed Markdown passes Prettier. Workflow formatting warning also occurs on
  main; preserve the requested one-line workflow change.
- Application lint, typecheck, tests and build are delegated to the PR's normal
  CI selection; no application source or dependency changed.
- Security, constitution, documentation-sync and task-completion reviews passed.
- PR: https://github.com/raphaeltm/simple-agent-manager/pull/3385
