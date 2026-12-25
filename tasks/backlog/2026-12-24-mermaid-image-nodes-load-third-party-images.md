# Mermaid image nodes load third-party images

## Problem

A Mermaid diagram in agent-written markdown can name an image for a node (the image shapes, for
example `imageSquare`, with an `img` URL). Mermaid 12.4.0 loads that image while it lays the
diagram out (`new Image(); img.src = node.img`), before the SVG it produces is sanitized. The
reader's browser therefore requests a URL the agent chose, on another site, when the diagram
renders. `renderMermaidSvg` (`packages/acp-client/src/mermaid.ts`) sets `securityLevel: 'strict'`
and `htmlLabels: false`, which do not stop this load.

Plain markdown images in inbox text are not affected: they stay links (Inbox v2 slice 3).

## Context

Found on 2026-12-24 by the security review of PR #3261 (Inbox v2 slice 3), by reading Mermaid's
source. Not introduced by that PR, and not yet reproduced in a browser.

## Acceptance Criteria

- [ ] Reproduce in a browser: a diagram with an image node, and a request observed to the
      other site.
- [ ] Rendering a diagram makes no request to another site (strip or refuse image nodes before
      render, or a Content Security Policy `img-src` that the diagram cannot escape).
- [ ] A test renders such a diagram and asserts no request leaves the app's origin.
- [ ] The security docs say what a diagram may and may not load.
