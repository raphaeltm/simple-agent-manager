# Require annotated staging videos in pull requests

Raphaël wants to see why each PR was worth merging, including fixes with no UI.
Agents record a real run, cut or speed up waits, highlight the decisive detail
and explain relevant iterations. Playback by the owner is optional.

## Preflight and acceptance

CI behavior, security-sensitive private evidence and documentation. No runtime
or external API change. GitHub's main ruleset requires Durable Object Workers.
PR Evidence can be waived. Follow the skip-marker guard's live metadata pattern
in the required full-history Secret Scan job. Validate the merge diff and head.
Never fetch a contributor URL, expose a Library credential or commit recordings.
The private video needs a local decode and visual review. CI can validate a
head-specific record and timeline but cannot judge the footage. Rules 13, 17,
25, 62, 74 and 83 apply.

- [x] Prove the real ready-PR path rejects missing, stale, incomplete and unsafe
      evidence, including non-UI changes, deletions and mixed diffs. Cover
      draft, docs-only, edited, main and manual behavior.
- [x] Provide repeatable recording, annotation, upload, download verification and
      concise PR instructions. Keep existing screenshots and reviews.
- [x] Validate CI routing, context budget, quality and specialist review.
      All 244 workflow tests passed on a clean checkout and all 152 agent
      instruction tests passed. The focused set includes 23 tests. Review
      caught stale cut plans and unexpected streams. Both have regressions.
      Root lint, typecheck, test and build passed.

## Release verification

[PR #3247](https://github.com/raphaeltm/simple-agent-manager/pull/3247) is
the record for the live trial against this final commit. Before merge, omit
the video on the first ready run and confirm the required check fails.
Capture staging and the real gate behavior, inspect the encoded frames,
verify the downloaded copy and link it on the PR. Verify the fresh green
run after attaching evidence. Keeping these results on the PR avoids
changing the commit that the video identifies.
