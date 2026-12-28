# Web App: Lazy Loading, Error Boundaries, and Accessibility

> **Reconciliation 2026-12-28:** the terminal UUID item is obsolete (#3246). Still open: an error
> boundary per route that can be reset, one around `MarkdownRenderer`, both with tests, labels on
> the workspace rename input and the follow-up textarea (`ProjectChatComposer.tsx:391` accepts a
> label, but not every caller passes one), and the `type="button"` check.

> **Reconciliation 2026-10-26:** Still open; pointers moved. In `apps/web/src/App.tsx` the lazy
> pages are now `:22-234`, the `page()` wrapper `:245-247` and the only `ErrorBoundary` `:288`;
> there is still no route-level or `MarkdownRenderer` boundary. The follow-up textarea is
> `apps/web/src/components/project-chat/ProjectChatComposer.tsx:327` and still has no `aria-label`.

> **Reconciliation 2026-09-30 (weekly queue audit): partially shipped; still open.**
>
> - **Shipped:**
>   - Route-level lazy loading with a Suspense boundary per route (`apps/web/src/App.tsx:22–195`
>     lazy pages, `:198–208` `page()` wrapper; PR #1850 1197facfc).
>   - `AuthProvider` context defaults to `null` and `useAuth()` throws outside the provider
>     (`apps/web/src/components/AuthProvider.tsx:54`; 860ee4a10).
> - **Still open:**
>   - A resettable `RouteErrorBoundary` per route, a boundary around `MarkdownRenderer`, and
>     their tests. Only the global `ErrorBoundary` exists (`App.tsx:250`).
>   - `aria-label` on the workspace rename input (`WorkspaceSidebar.tsx:226–237`) and on the
>     follow-up textarea, which now lives in `project-chat/ProjectChatComposer.tsx:294`.
>   - `type="button"` audit: a rough scan finds ~190 native buttons without `type` across ~72
>     `apps/web` files. A lint rule may beat a one-off sweep.
>   - `crypto.randomUUID()` instead of the `Math.random()` UUID in
>     `packages/terminal/src/hooks/useTerminalSessions.ts:127–133`.
> - **Moot/dropped:** keeping ProjectChat and Project eager. Rule 60 and #1850 made only
>   Dashboard and Landing static imports (`App.tsx:19–20`).

## Problem Statement

The web app eagerly imports all page components, increasing initial bundle size. There are no granular error boundaries (only one global), so a crash in any component takes down the whole page. Several accessibility issues exist (missing aria-labels, missing button types). AuthProvider's context default makes it impossible to detect usage outside the provider. Terminal session IDs use `Math.random()` instead of `crypto.randomUUID()`.

## Research Findings

### Key Files

- `apps/web/src/App.tsx` — all 37 page imports are eager; single global `ErrorBoundary`
- `apps/web/src/components/ErrorBoundary.tsx` — class-based, global scope, reload/home recovery
- `apps/web/src/components/AuthProvider.tsx` — context default is a valid object (not null), so the null check in `useAuth()` never fires
- `apps/web/src/components/WorkspaceSidebar.tsx:236` — rename input missing `aria-label`
- `apps/web/src/components/project-message-view/FollowUpInput.tsx:66` — textarea missing `aria-label`
- `apps/web/src/components/MarkdownRenderer.tsx` — renders user/agent markdown, prone to parsing errors
- `packages/terminal/src/hooks/useTerminalSessions.ts:91-97` — manual UUID generation with `Math.random()`
- `packages/ui/src/components/Spinner.tsx` — existing Spinner component to use as lazy loading fallback

### Lazy Loading Targets

Priority (heavy/rarely visited):

- Admin pages (Admin, AdminAnalytics, AdminErrors, AdminLogs, AdminOverview, AdminStream, AdminUsers)
- AccountMap (imports ReactFlow)
- CreateWorkspace
- IdeaDetailPage
- ProjectSettings
- ProjectLibrary, ProjectActivity, ProjectNotifications, ProjectTriggers, ProjectTriggerDetail
- UiStandards
- Settings sub-pages
- Node/Nodes pages
- TaskDetail
- Workspace page

Keep eager (frequently visited):

- Dashboard, ProjectChat, Landing, Project (layout shell)

### Button Type Audit

62 buttons across 18 files missing `type="button"`. Key files: AccountMap, AdminUsers, Chats, IdeaDetailPage, IdeasPage, Node, ProjectLibrary, ProjectNotifications, ProjectSettings, ProjectTriggerDetail, ProjectTriggers, SettingsNotifications, TaskDetail, WorkspaceCreateMenu, WorkspaceHeader, WorkspaceStatus, workspace/index, PeriodSelector.

## Implementation Checklist

### 1. Route-level lazy loading

- [ ] Add `React.lazy()` imports for all non-core page components in `App.tsx`
- [ ] Wrap lazy-loaded route elements with `<Suspense fallback={<Spinner />}>`
- [ ] Keep Dashboard, ProjectChat, Landing, Project as eager imports

### 2. Granular ErrorBoundary component

- [ ] Create `RouteErrorBoundary` component with "Something went wrong" message and "Try again" button that resets the boundary
- [ ] Wrap each route-level component in App.tsx with `RouteErrorBoundary`
- [ ] Wrap `RenderedMarkdown` in `MarkdownRenderer.tsx` with the error boundary

### 3. Accessibility fixes

- [ ] Add `aria-label="Workspace name"` to rename input in WorkspaceSidebar.tsx
- [ ] Add `aria-label` to textarea in FollowUpInput.tsx
- [ ] Add `type="button"` to all non-submit buttons missing it across 18 files

### 4. AuthProvider context fix

- [ ] Change `createContext` default to `null` with type `AuthContextValue | null`
- [ ] Update `useAuth()` to properly detect null and throw helpful error

### 5. Replace Math.random() UUID

- [x] Obsolete (#3246): Replace manual UUID generation in `useTerminalSessions.ts` with `crypto.randomUUID()`

### 6. Testing

- [ ] Write tests for `RouteErrorBoundary` component
- [ ] Test lazy-loaded routes render correctly
- [ ] Run `pnpm typecheck`, `pnpm test`, `pnpm build`

## Acceptance Criteria

- [ ] Heavy page components are lazy-loaded with code splitting
- [ ] Each route has a granular error boundary that can be reset without reloading
- [ ] MarkdownRenderer has an error boundary
- [ ] All interactive buttons have explicit `type="button"` attribute
- [ ] Workspace rename input and follow-up textarea have aria-labels
- [ ] AuthProvider context uses null default with runtime check
- [x] Obsolete (#3246): Terminal session IDs use crypto.randomUUID()
- [ ] All existing tests pass
- [ ] Build produces separate chunks for lazy-loaded routes
- [ ] No breaking changes to existing behavior
