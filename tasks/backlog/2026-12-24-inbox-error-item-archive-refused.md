# Inbox: a problem item SAM filed could not be archived by the person it was shown to

## Problem

During the staging2 live check for Inbox v2 slice 1 (PR #3256, 2026-12-24), SAM filed a problem
item for the test project. The signed-in test account saw the item in its inbox, but archiving it
through the inbox route returned `403` with "You cannot act on this item". The item stayed in the
inbox with no way for that person to clear it.

What is known:

- The item was a system error item (`ask:` store), filed by SAM, not by an agent.
- The account could list and open it.
- `POST /api/projects/:projectId/inbox/items/:ref/archive` returned 403 for it.

What is not known: whether the refusal is intended for this item (for example an error that only
**Retry** or **Resume** may close) and the row should then not offer Archive, or whether the
permission check is wrong for system-filed errors. The item's `canAct` value at the time was not
recorded.

## Context

Found while cleaning up test data after the live check. It did not block the check. The item
reference on staging2 was `ask:01MAMDYSJN3ZR0MZV7X7HVCHDH`; staging data may have been reset since.

## Acceptance Criteria

- [ ] Reproduce on a local or staging installation: have SAM file a problem item, then archive
      it as a person who can see it. Record `canAct`, the item's kind and the response.
- [ ] If the refusal is intended, the item view and the list do not offer Archive for it, and
      the person is told what clears it.
- [ ] If it is not intended, the person can archive it, with a test through the real route on a
      real SQL engine for a system-filed error item.
