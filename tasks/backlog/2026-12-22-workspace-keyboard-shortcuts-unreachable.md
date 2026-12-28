# Several workspace keyboard shortcuts cannot fire

> **Reconciliation 2026-12-28:** the new-terminal shortcut went away with terminals (#3246). Still
> open: ⌘+Shift+/ on macOS, Ctrl+Shift+/ elsewhere (`apps/web/src/lib/keyboard-shortcuts.ts:163-169,202-206`), Ctrl+Tab and
> Ctrl+Shift+Tab (`:121-134`), and the Playwright test.

## Problem

`apps/web/src/lib/keyboard-shortcuts.ts` defines shortcuts the page cannot receive or match:

- **Show keyboard shortcuts** (⌘/Ctrl+Shift+/) is `key: '/'` with `meta` and `shift`. `matchesShortcut`
  compares `e.key`, which is `?` when Shift is held on a US layout, so it never matches there.
- **New terminal tab** (⌘/Ctrl+Shift+T) and **Next/Previous tab** (Ctrl+Tab, Ctrl+Shift+Tab) are
  reserved by Chrome (reopen closed tab, switch browser tab); pages do not receive them.

## Context

Found by the local docs reviewer (2026-12-22). The Creating Workspaces guide no longer advertises
these shortcuts and points to the ⌘K / Ctrl+K command palette instead.

## Acceptance Criteria

- [ ] Every shortcut listed in the help and command palette fires in Chrome on macOS and Linux
- [ ] Shift-modified symbol shortcuts match on `e.code` or the shifted `e.key`
- [ ] Browser-reserved combinations are replaced
- [ ] Playwright test presses each shortcut on the workspace page and asserts its effect
