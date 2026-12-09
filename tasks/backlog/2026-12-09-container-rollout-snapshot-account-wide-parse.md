# Staging deploys blocked by an unreadable container record anywhere in the account

## Problem

From some time after 20:29Z on 2026-12-09, every primary staging deploy (`deploy-staging.yml`, environment
`staging`) fails in the pre-deploy step `pnpm tsx scripts/deploy/wait-container-rollout.ts snapshot` with
`Unreadable container API version`, before anything is deployed. Runs 48411965250 and 48413017611, branch
`sam/fix-mcp-uploadtolibrary-refused-7bj3bj`. The last successful staging deploy was 48398310839 (20:29Z).

`createRolloutApi().applications()` in `scripts/deploy/container-rollout.ts` runs `version(a.version)` on **every**
container application in the Cloudflare account. `snapshotApplications` then filters to this installation's
names. The staging account is shared by `staging`, `staging2` and the installer rehearsal (lease held by main
since 20:31Z, task 01M98WFM7MG0A28K1EZTMDNP9C). One application or rollout with a missing or non-integer
`version`, `target_version` or step `percentage`, anywhere in the account, therefore fails every installation's
deploy. The error names neither the application nor the field.

Unproven: which record is unreadable. `CF_TOKEN` in agent workspaces cannot read the containers API
(`Authentication error`).

## Acceptance Criteria

- [ ] Identify the unreadable record (application name, field, value) with a token that can read containers.
- [ ] Parse and validate only the applications this deploy manages (by name). Unrelated applications in the
      account must not fail the snapshot. Keep failing closed for this installation's own apps and rollouts.
- [ ] The error names the application and field that could not be read.
- [ ] Regression test: an unrelated application with `version: null` does not fail the snapshot; the same
      shape on a managed application still does.
