# Chat markdown loads images from other sites

## Problem

A message in a project chat that contains a Markdown image pointing at another site makes the
reader's browser request that image. The inbox does not: there an outside image stays a plain
link (inbox v2, decision D4). The request tells the other site that the message was read, and
from which address.

## Context

Seen on staging2 on 2026-12-25 while checking inbox v2 slice 3 (PR #3261): the same agent
message made one request to the outside host from the chat page and none from the inbox item.
Not caused by that PR; the chat renderer behaved this way before it.

## Acceptance criteria

- [ ] Decide whether the chat should follow the inbox (outside images as links) or keep loading
      them, and record the decision.
- [ ] If it follows the inbox: an outside image in a chat message makes no request until the
      person asks for it, with a test that fails on a request to another origin.
- [ ] `apps/www/src/content/docs/docs/guides/chat-features.md` says what the chat does.

## Also: an image named in a Mermaid diagram

A Mermaid diagram can also load an outside image, on every surface that renders Mermaid. That includes
the inbox, whose link rule for outside images does not cover diagrams. There are two ways: a node that contains an `img` tag,
and the image shapes (for example `imageSquare`) that take an `img` URL. Mermaid 12.4.0 loads the
image while it lays the diagram out (`new Image(); img.src = node.img`), before its SVG is
sanitized. `renderMermaidSvg` (`packages/acp-client/src/mermaid.ts`) sets `securityLevel: 'strict'`
and `htmlLabels: false`, which do not stop this. The image shapes were found by reading Mermaid's
source in the security review of PR #3261 and have not been reproduced in a browser.
`apps/www/src/content/docs/docs/architecture/security.md` records the risk under "Mermaid
diagrams". Cover it in the same fix. (`2026-12-24-mermaid-image-nodes-load-third-party-images` was
merged into this file on 2026-12-28.)

- [ ] Reproduce in a browser: a diagram with an image shape, and a request observed to the other
      site.
- [ ] A diagram whose node names an outside image, by tag or by shape, makes no request to another
      origin, on every surface that renders Mermaid (chat, inbox, Library, ideas, file viewers and
      diffs all use `apps/web/src/components/MarkdownRenderer.tsx` or the chat renderer), with a test that fails on such a request (strip
      or refuse image nodes before rendering, or a Content Security Policy `img-src` that the
      diagram cannot escape).
- [ ] The security docs say what a diagram may and may not load.
