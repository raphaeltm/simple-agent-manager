# A new chat's suggestions show the repository's whole address

**Problem.** In a project whose repository SAM hosts itself (`repoProvider: artifacts`), the suggestions of
an empty chat say "What's in https://….artifacts.cloudflare.net/git/default/…?". The address does not
wrap, so it runs over the suggestion beside it (seen at 1280 px).

**Context.** Seen on staging on 2026-12-26 while testing own machines (PR #3293). Not caused by it.

## Acceptance criteria

- [ ] The suggestions use the project's name when the repository has no short `owner/name`
- [ ] A long name wraps inside its button at 375 px and 1280 px
