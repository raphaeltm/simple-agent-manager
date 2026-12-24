# Require narrated-in-text MP4 evidence for staging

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
- [ ] Exercise the gate on its own PR. Capture live staging and actual gate
      behavior, inspect the encoded frames, verify the Library copy and link it.
- [ ] Validate CI routing, context budget, quality and specialist review.
