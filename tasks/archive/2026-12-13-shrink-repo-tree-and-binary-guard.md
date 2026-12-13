# Shrink the repository tree and stop binary bloat

SAM task: 01M9R68NCPGSSW1SQA7AQ3NAJP (parent 01M9R5S2AD655MDN47RRP0EBKX). Plan: idea 01M9R56G5VCK40K2P9037Y13NC, level 1.

## Problem

The current tree becomes the first commit of a planned fresh history. About 300 MB of it is
evidence screenshots and oversized website images. Nothing stops new binaries from landing.

## Research findings

- Tracked tree at 472c847c7: 12,993 files, 438.9 MB on disk. PNG 286 MB, JPG 37 MB, WebP 12 MB.
- Evidence binaries: `tasks/evidence` (865 files, 226 MB), `docs/notes` (45, 15 MB),
  `.pr-evidence/2889` (12, 6 MB), `docs/evidence` (4, 3 MB), `apps/installer/review` (28, 3 MB,
  written by `apps/installer/scripts/review-images.mjs`), `experiments/cloudflare-tunnel/evidence`
  (16, 0.3 MB). Text evidence (md/json) in these dirs is small and stays.
- 31 markdown files outside the evidence dirs link to evidence paths (mostly `tasks/archive/*`,
  one blog post, `docs/audits/...`, `scripts/diagnostics/...`); READMEs inside evidence dirs link
  to sibling images.
- `apps/www/public/images` 80 MB: `features` 49.5 MB (PNG fallback 43 MB + WebP 6 MB, rendered by
  `OptimizedFeatureImage.astro` as `<picture>` with a WebP source), `blog` 14 MB (26 non-palette
  PNGs hold 10 MB), `docs` 14 MB (21 images wider than 2000 px hold 6.4 MB).
- Unreferenced www images: `features/sam-admin-usage-nodes*`, `features/sam-usage-compute*`,
  `hero/*` (stale comment in `ImagerySection.astro`), `images/icon.png`, `images/sam-screenshot.*`,
  `docs/connected-accounts-connect.png`. `features/sam-hero-phone*` is a source for
  `scripts/build-brand-captures.ts`, keep.
- Instructions: rule 17 already stores screenshots in gitignored `.tmp/` and asks for a PR comment,
  but agents have no image host, so they committed to `tasks/evidence/` and `.pr-evidence/<pr>/`
  and linked raw URLs. `check-preflight-evidence.ts` `SCREENSHOT_LINK_PATTERN` accepts an image
  link, a direct image URL, or `#issuecomment-`; it does not accept a SAM Library link.
- Existing guards: `quality:no-tracked-stale-binaries` (one path), gitleaks PR-range in the
  Secret Scan job (runs on every PR including drafts, `fetch-depth: 0`).
- `.codex/`: only `config.toml` and `hooks/*` are tracked (authored config). Nothing runtime.

## Checklist

- [x] Remove evidence binaries from the six evidence locations; keep md/json
- [x] Rewrite every markdown link to a removed file to a permalink at the main SHA
- [x] Gitignore `apps/installer/review` images; update its README
- [x] Instructions: rule 17, 04, 37, prototype skill, PR template, full-rule references point at
      the Library (`upload_to_library`) or gitignored `.tmp/`; never commit evidence
- [x] `check-preflight-evidence.ts`: accept a SAM Library preview link as screenshot evidence; tests
- [x] New `pnpm quality:large-binaries` check (added or grown binaries over a configurable
      threshold, explicit allowlist), tests with incident case and controls, measured noise,
      wired into CI, README entry
- [x] www features: WebP only (drop PNG fallback), component reads WebP size, data/pages
      reference `.webp`, optimize script removes PNG after conversion, brand-capture script reads
      either
- [x] www blog/docs: palette-compress non-palette PNGs, resize docs wider than display need
- [x] Delete unreferenced www images; fix stale hero comment
- [x] www build passes; Playwright visual check of changed pages at 375 and 1280
- [x] Report before/after tip size in PR

## Acceptance criteria

- Tracked tree shrinks by at least 250 MB; no dangling markdown links to removed files
- No agent instruction tells agents to commit screenshots/evidence
- PR evidence checks pass with unchanged meaning (plus Library links)
- Large-binary check fails on an incident-shaped PR and passes controls; runs in CI
- www build passes and changed pages render images at mobile and desktop widths

## Outcome (2026-12-13)

- Tracked tree 438.9 MB -> 134.1 MB; fresh one-commit repo pack 333.3 MiB -> 58.4 MiB; `apps/www/public/images` 80.4 -> 29.2 MB.
- 970 evidence binaries removed; 133 permalinks on 472c847c7, all verified with `git cat-file -e`.
- `pnpm quality:large-binaries` blocking in Secret Scan; 400-commit history sample: 63 findings, all incident class.
- www build passes; Playwright over the built site (7 pages x 375/1280 x dark/light) found no broken images or overflow.
- Reviews: test-engineer found a tab-in-path parse gap, renames into evidence paths, and allowlist-over-evidence precedence: all fixed with discriminating tests.

## Deferred / dependencies

- Permalinks need `472c847c7` reachable after the fresh-history cut-over. Keeping old `main` as an archive tag is step 5 of the cut-over plan in idea 01M9R56G5VCK40K2P9037Y13NC (owner: parent task 01M9R5S2AD655MDN47RRP0EBKX); this PR does not change history.
- No staging deploy: no control-plane runtime change, and the marketing site has no staging (`deploy-www.yml` deploys from `main`). Production site smoke after merge.
