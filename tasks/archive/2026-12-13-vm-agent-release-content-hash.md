# VM agent release identity: content hash of build inputs

SAM task: 01M9R689S252C1JQWZ0X7EV8MB. Idea: 01M9R56G5VCK40K2P9037Y13NC (repo shrink / history restart, step 1).

## Problem

`scripts/deploy/resolve-vm-agent-release.sh` sets the VM agent release to "the last commit that
changed packages/vm-agent build inputs". That needs full git history in every build (CI deploy,
installer artifacts, installer build proof, installer engine preflight, builder bootstrap), and a
history rewrite would rotate the release with no code change, making every running node
ineligible for reuse once (rule 74 incident class).

## Research findings

- Consumers of `release=` require 40 lowercase hex: cloud-init `validate.ts`, installer-engine
  preflight regex, R2 key paths, `VM_AGENT_REQUIRED_VERSION`. Keep that format.
- `build_date` comes from the release commit's committer date. A content hash has no date.
  `BuildDate` is display-only (rule 54 3c); Go default and web UI already handle `unknown`.
  Installer-engine preflight requires `Date.parse(build_date)` to be finite: must change.
- `git ls-tree` does not support `:(exclude)` pathspec magic; `git diff-tree <empty-tree> <commit>`
  does, with identical pathspec semantics to the old `rev-list`. Needs only commit + trees, so works
  in shallow and `blob:none` clones. Planned to pin `-O/dev/null`, `--no-renames`, `-z` and
  `hash-object --no-filters`; testing showed plumbing ignores order-file, rename and abbrev
  config, so only `-z` (core.quotePath) is needed, plus hashing from stdin (no filters).
- Full-history requirements that exist only for the resolver: deploy-reusable checkout
  (`fetch-depth: 0` + `blob:none`), installer-artifacts checkout, installer-engine preflight
  `is-shallow-repository` refusal (also runs in deploy-reusable via installer-engine-ci-cli),
  installer-builder-bootstrap.sh shallow assertion, rule 54 text, internal-repo.ts comment.
- Kept: release.yml (ancestry and tag checks), ci.yml lint / secret-scan (PR range) /
  code-quality / govulncheck-diff (diff against base), update-self-hosted.yml (fork sync).
- installer-source-cache.mjs clones full history and bundles HEAD, then asserts non-shallow.
  Making installer clones / internal repo import shallow touches the bundle format and the
  embedded maintenance supervisor bootstrap; defer to the idea (not safe mid-takeover).
- installer-builder-bootstrap-fit.sh builds with VERSION=$SAM_SOURCE_COMMIT and its date: fit-only
  build proof, not a release; check whether it should use the resolver.

## Checklist

- [x] Resolver: content hash (diff-tree manifest, versioned, fail closed), build_date=unknown
- [x] installer-engine preflight: drop shallow refusal, accept build_date=unknown
- [x] installer-builder-bootstrap.sh: drop shallow assertion tied to the resolver
- [x] deploy-reusable.yml / installer-artifacts.yml / installer-build-proof.yml: drop fetch-depth 0 where only for resolver
- [x] Tests: divergence, convergence, excluded paths, shallow clone same identity, degraded input fails closed, config independence
- [x] Update installer-engine tests and workflow tests
- [x] Docs: rule 54, internal-repo.ts comment, any public docs mentioning release = commit
- [x] Record deferred installer shallow import in the idea (idea note 01M9R7DCPCCK9N1ZK39W0CE9ZE)
- [x] PR notes the one-time release rotation on merge

## Acceptance criteria

- Identical vm-agent inputs give an identical release across clones, including depth-1 clones.
- A commit not touching vm-agent build inputs keeps the release; an input change rotates it.
- Degraded input (missing commit, no agent inputs) fails closed; never falls back to a commit SHA.
- Reproducible-build check and installer engine tests pass.

## Implementation notes

- Manifest: `git diff-tree -r -z <empty-tree> <commit> -- <pathspecs>` (same pathspecs as before),
  prefixed with `sam-vm-agent-release-v1`, hashed with `git hash-object --stdin` (40 hex).
- Plumbing ignores diff.orderFile / renames / abbrev config (checked); only core.quotePath reaches
  output, so `-z` is the one guard. Verified discriminating: removing `-z` fails the config test.
- New tests fail against the old resolver: shallow clone, history rewrite, fail-closed, and
  "not a commit ID".
- Self-host (`scripts/selfhost/vm-agent-artifacts.ts`) also parsed build_date as ISO: updated.
- installer-builder-bootstrap-fit.sh builds with VERSION=$SAM_SOURCE_COMMIT: a capacity-fit proof,
  not a published release; left unchanged.
- `ci-suite-selection.test.ts > packages` fails locally only because of ignored generated
  `apps/www/public/scripts/mermaid-chunks/` files; unrelated.

## Staging verification (2026-12-14, primary staging, installation-service path)

- `staging-service.mjs deploy staging --commit 2b46d775` job 0da01872adc8729082c292bf2721b6ed completed 04:54Z
  (preflight ran the new resolver; "Publishing agent artifacts" uploaded the content-hash release, no immutable-key conflict).
- `GET /api/agent/install-script` requests `release=a427371313a1f61c1f1792b4d052df0365a3e386`; the R2 download for it returns 200.
- New node 01M9SERYFNTKG4ANQWM18S02NT: first heartbeat 05:03:09Z; `system-info` reports agent version
  `a427371313a1f61c1f1792b4d052df0365a3e386`, buildDate `unknown`, go1.26.12. Deleted (both test nodes NOT_FOUND).
- Smoke: 12 passed, 1 skipped (opt-in perf audit). The first run's 3 Settings failures were 429 token-login
  rate limits caused by my concurrent VM-check login; re-run alone: 3/3 passed.
- Slot released 05:06Z.
