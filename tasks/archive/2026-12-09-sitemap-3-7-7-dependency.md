# Complete original sitemap dependency PR 3082

Preserve the original Dependabot branch and history. Complete the supported
@astrojs/sitemap 3.7.4 to 3.7.7 update with narrow marketing validation.

## Research

- Official releases 3.7.5, 3.7.6 and 3.7.7 improve chunk performance and fix
  inherited-property locale matching and rewritten chunk URLs.
- Existing Astro config uses the canonical public URL and excludes /brand/.
  It uses neither custom chunks nor locale configuration.
- Version 3.7.7 requires sitemap ^10.0.0 and zod ^4.6.7. Sitemap 10 requires
  Node >=22.22.1; the existing CI Node 22.23.5 satisfies it.
- Dependabot also re-resolved Node types and a coverage snapshot across the
  workspace. Preserve the baseline graph outside the sitemap dependency tree.
- The original hosted benchmark failed while apt could not install libc6-dbg
  for valgrind. That failure does not demonstrate a sitemap regression; retain
  all existing CI gates and observe the final candidate's actual results.

Official documentation:
https://docs.astro.build/en/guides/integrations-guide/sitemap/
https://github.com/withastro/astro/releases/tag/%40astrojs%2Fsitemap%403.7.5
https://github.com/withastro/astro/releases/tag/%40astrojs%2Fsitemap%403.7.6
https://github.com/withastro/astro/releases/tag/%40astrojs%2Fsitemap%403.7.7

## Implementation and verification

- [x] Associate assigned original and reconcile ownership and all PR evidence.
- [x] Record preflight before implementation.
- [x] Keep the required sitemap upgrade and remove incidental lock drift.
- [x] Verify frozen install and semantic graph scope.
- [x] Run www lint, typecheck, unit tests, build and link checks.
- [x] Verify generated canonical sitemap URLs and brand exclusion.
- [x] Complete applicable public-site or preview proof.
- [x] Obtain independent local specialist and completion reviews.
- [x] Record durable Specialist Review Evidence and request CodeRabbit once.
- [x] Reconcile current full applicable CI and all actual findings.
- [x] Normal merge original after release and lease reconciliation.
- [x] Verify actual existing release, basic public-site smoke and cleanup.

No app API or VM sweep, force push, peer override, security/test/CI weakening,
replacement PR, manual production deploy or new deployment authority.

## Local proof (2026-12-09)

Node 22.23.5 frozen install passes without peer overrides. All non-www importers
and unrelated package/snapshot nodes match main 56825a3. Marketing lint passes;
template checking reports one existing baseline error and zero new errors,
zero warnings and 15 hints. Nine unit files / 66 tests pass. Production build
emits 311 pages; the post-build link check finds zero broken links across 53
documentation pages.

At 19:08 UTC, HTTP requests to the home page, overview, self-hosting guide, brand
page, robots.txt, sitemap index and sitemap chunk all returned 200 from both the
local production preview and existing public site. Both XML chunks contain the
same 310 unique canonical HTTPS URLs; brand is excluded. Every generated URL
has a built route. An initial custom-user-agent public request returned 403;
normal browser-user-agent requests succeeded without configuration changes.

App API/VM staging and changed-UI visual gates are inapplicable to this
marketing sitemap graph change; local production preview and public-site proof
cover the relevant surface. Hosted final-head CI, review, normal merge, actual
automatic release and cleanup remain required.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3082 merged on 2026-12-09 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 4 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3082's description and comments, not re-run here.
