# The "+" on a workspace that belongs to a chat makes a session nobody can see

## Problem

A workspace page that is linked to a project chat shows only that chat. Its "+" button still creates
another agent session, which the page then does not show (`useWorkspaceTabs.ts`). The extra session
has no activity state, so the lookup of the newest agent session answers "not idle (unknown)" and the
chat never sleeps.

## Context

Found on 2026-12-26 while testing PR #3289 on staging2. It is older than that change and happens on
cloud machines too.

## Acceptance criteria

- [ ] "+" is absent on a workspace linked to a chat, or the session it makes is visible there
- [ ] A session without activity state does not keep an otherwise idle chat awake
- [ ] Tests for both
