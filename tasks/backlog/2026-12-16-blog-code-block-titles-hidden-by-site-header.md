# Blog code-block file titles are hidden by the site header's global `.header` rule

## Problem

Code blocks on the marketing site that use a file title (` ```typescript title="path/to/file.ts" `)
never show the title tab. Expressive Code renders the title in `<figcaption class="header">`, and the
shared site header stylesheet `packages/ui/src/brand/header.css` declares an unscoped `.header` rule
(`position: fixed; top: 8px; left: 50%; z-index: 100; ...`). That rule wins over Expressive Code's
own `.expressive-code .frame .header { position: relative; }`, so every code-block title is pulled
out of its frame and pinned behind the fixed site navigation.

Measured on the live site (2026-12-16, `/blog/sams-journal-the-sleep-that-outlived-the-tab/`,
1280px, light): the code frame is at y=2881, while its `figcaption.header` computes
`position: fixed` at x=40, y=8, 1200x50, the same box as the site nav. The title text
(`apps/api/src/services/session-sleep-request.ts (simplified)`) is in the HTML but never visible.

This affects every blog post and docs page that uses `title="..."`, which
`apps/www/src/content/CLAUDE.md` asks for on every code block quoted from a file.

## Context

Found while checking the 2026-12-16 journal post
(`sams-journal-the-slowdown-that-was-a-different-cpu.md`) in Chromium. Last changes to the header
files: #2475 and #2655. Matching rule found with a CSSOM walk over `document.styleSheets` for rules
whose selector matches the figcaption and set `position`.

## Acceptance Criteria

- [ ] The site header's styles no longer match elements outside the site header (scope the class,
      for example `.site-header`, or nest the rules under the header's root element)
- [ ] Every user of the shared header (`apps/www/src/components/Header.astro` and the
      `apps/installer/src/pages/*.astro` pages) still renders identically at 375px and 1280px in both
      themes (rule 17 visual audit, since `packages/ui` changes)
- [ ] On a built blog post, a titled code block shows its title tab inside the frame, in both themes
      and at phone width
- [ ] A browser test asserts a titled code block's caption is inside its frame (not `position: fixed`)
