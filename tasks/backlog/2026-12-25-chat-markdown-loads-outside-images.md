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

A Mermaid diagram node that contains an `img` tag can also load an outside image. Mermaid lays
the diagram out in the live page before its SVG is sanitized (`renderMermaidSvg` in
`packages/acp-client/src/mermaid.ts`), so the image can be fetched once while the diagram
renders. `apps/www/src/content/docs/docs/architecture/security.md` records this under "Mermaid
diagrams". Cover it in the same fix.

- [ ] A diagram whose node names an outside image makes no request to another origin, in the
      chat and in Library markdown, with a test that fails on such a request.
