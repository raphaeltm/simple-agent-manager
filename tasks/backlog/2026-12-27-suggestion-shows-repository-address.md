# A suggestion on the empty chat page shows the whole repository address

## Problem

In a project whose repository SAM hosts (`repoProvider: artifacts`), the first suggestion on the empty
chat page reads "What's in https://<account>.artifacts.cloudflare.net/git/default/<name>.git?". The
address runs over the card next to it.

## Context

Seen on staging on 2026-12-27 at 1280 px, while testing own Macs (#3293). A GitHub project shows its short
name there.

## Acceptance Criteria

- [ ] The suggestion names the project or a short repository name, never an address
- [ ] Long names wrap or are cut off inside the card, on a phone and on a desktop
- [ ] A page test covers a project hosted by SAM
