/**
 * Approved commands in the web app: the chat Commands panel, the rail tool that opens it and
 * the inbox review that decides a pending revision.
 *
 * Real components and hooks; `fetch` is mocked at the network edge and every request asserted
 * on, so the tests see the same URLs and bodies the API receives (shared contract types).
 */
import type {
  ApprovedCommandRun,
  ApprovedCommandsView,
  CommandRevision,
  InboxItem,
} from '@simple-agent-manager/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/hooks/useQueryScope', () => ({ useQueryScope: () => 'user-1' }));

const { ApprovedCommandsDrawer } =
  await import('../../../src/components/approved-commands/ApprovedCommandsDrawer');
const { InboxAnswerControls } = await import('../../../src/components/inbox/InboxAnswerControls');
const { useSessionTools } =
  await import('../../../src/components/project-message-view/useSessionTools');
const model = await import('../../../src/components/approved-commands/approved-commands-model');
const inboxModel = await import('../../../src/components/inbox/inbox-model');

const SHA = 'a'.repeat(40);
const SECRET = 'canary-secret-value-9f3e';

function revision(overrides: Partial<CommandRevision> = {}): CommandRevision {
  return {
    id: '01REVPENDING00000000000002',
    agent: 'Astra',
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    commands: [
      {
        name: 'test-export',
        argv: ['pnpm', 'test', '--filter', 'exporter'],
        requires: [],
        timeoutMs: 300_000,
      },
      {
        name: 'build',
        argv: ['pnpm', 'build'],
        setupArgv: ['pnpm', 'install', '--frozen-lockfile'],
        requires: ['test-export'],
        timeoutMs: 600_000,
      },
      {
        name: 'check-sample',
        argv: ['node', 'scripts/check sample.mjs'],
        requires: ['test-export', 'build'],
        timeoutMs: 120_000,
        secretName: 'READER_KEY',
      },
    ],
    ...overrides,
  };
}

const ACTIVE = revision({
  id: '01REVACTIVE000000000000001',
  commands: [
    { name: 'test-export', argv: ['pnpm', 'test'], requires: [], timeoutMs: 300_000 },
    { name: 'lint', argv: ['pnpm', 'lint'], requires: [], timeoutMs: 60_000 },
  ],
});

function run(overrides: Partial<ApprovedCommandRun> = {}): ApprovedCommandRun {
  return {
    id: '01RUN00000000000000000001',
    name: 'test-export',
    revisionId: ACTIVE.id,
    status: 'passed',
    commitSha: SHA,
    prerequisiteIds: [],
    startedAt: new Date(Date.now() - 120_000).toISOString(),
    finishedAt: new Date(Date.now() - 60_000).toISOString(),
    message: 'All 42 tests passed',
    output: 'ok 42 tests',
    ...overrides,
  };
}

function view(overrides: Partial<ApprovedCommandsView> = {}): ApprovedCommandsView {
  return {
    active: ACTIVE,
    pending: revision(),
    canDecide: true,
    unavailableReason: null,
    eligibility: {
      'test-export': { ok: true, commitSha: SHA, prerequisiteIds: [] },
      lint: { ok: false, blockedBy: 'test-export' },
    },
    runs: [run()],
    hasMoreRuns: false,
    ...overrides,
  };
}

const VIEW_PATH = '/api/projects/p1/sessions/s1/approved-commands';
const calls: { method: string; path: string; body: unknown }[] = [];
let current: ApprovedCommandsView | null = view();
let postResult: (body: Record<string, unknown>) => ApprovedCommandsView | 'error' = () => view();

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  calls.length = 0;
  current = view();
  postResult = () => view({ pending: null });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: url.pathname, body });
      if (url.pathname === VIEW_PATH && method === 'GET')
        return current
          ? json(200, current)
          : json(404, { error: 'NOT_FOUND', message: 'Not found' });
      if (url.pathname === VIEW_PATH && method === 'POST') {
        const result = postResult(body);
        if (result === 'error')
          return json(409, { error: 'CONFLICT', message: 'That revision is no longer pending.' });
        current = result;
        return json(200, result);
      }
      if (url.pathname.endsWith('/answer')) return json(200, { ref: 'ask:1', outcome: 'answered' });
      return json(404, { error: 'NOT_FOUND', message: 'Unmocked' });
    })
  );
});

afterEach(() => vi.unstubAllGlobals());

function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function wrap(client: QueryClient, node: ReactNode) {
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>
  );
}

function reviewItem(overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    ref: 'ask:01ASK',
    store: 'ask',
    kind: 'review',
    projectId: 'p1',
    projectName: 'Acme',
    sessionId: 's1',
    topic: 'Exporter',
    taskId: 't1',
    stackKey: 's1',
    title: 'Review commands for this chat',
    body: null,
    blocking: false,
    agentState: 'waiting',
    status: 'open',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    failureCount: null,
    expiresAt: null,
    dueAt: null,
    answerSpec: { type: 'acknowledge' },
    links: [{ kind: 'command_revision', id: revision().id, label: 'Review commands' }],
    canAct: true,
    untrustedContent: true,
    ...overrides,
  };
}

const permission = { state: 'idle', detail: null, retry: () => undefined } as never;

describe('approved-commands model', () => {
  it('diffs a pending revision against the active one, field by field', () => {
    const entries = model.diffRevisions(ACTIVE, revision());
    expect(entries.map((e) => [e.name, e.change])).toEqual([
      ['test-export', 'changed'],
      ['build', 'added'],
      ['check-sample', 'added'],
      ['lint', 'removed'],
    ]);
    expect(entries[0]?.changedFields).toEqual(['argv']);
    expect(model.diffRevisions(null, revision()).every((e) => e.change === 'added')).toBe(true);
    expect(model.diffRevisions(ACTIVE, ACTIVE).every((e) => e.change === 'unchanged')).toBe(true);
  });

  it('shows arguments exactly, quoting only what a shell would split', () => {
    expect(model.formatArgv(['node', 'scripts/check sample.mjs', "it's", ''])).toBe(
      `node 'scripts/check sample.mjs' 'it'\\''s' ''`
    );
    expect(model.formatArgv(['pnpm', '--filter=@sam/web', 'a,b'])).toBe(
      'pnpm --filter=@sam/web a,b'
    );
  });

  it('words eligibility from the server without deciding it', () => {
    expect(
      model.eligibilityText('build', { ok: true, commitSha: SHA, prerequisiteIds: [] })
    ).toEqual({
      ready: true,
      text: 'Ready on aaaaaaa',
    });
    expect(model.eligibilityText('build', { ok: false, blockedBy: 'test-export' }).text).toBe(
      'Locked until test-export passes'
    );
    expect(model.eligibilityText('build', { ok: false, blockedBy: 'build' }).text).toBe(
      'Not available'
    );
  });

  it('verifies the inbox link against the pending revision only', () => {
    const v = view();
    expect(model.isVerifiedPendingRevision(v, revision().id)).toBe(true);
    expect(model.isVerifiedPendingRevision(v, ACTIVE.id)).toBe(false);
    expect(model.isVerifiedPendingRevision(view({ pending: null }), revision().id)).toBe(false);
  });

  it('never offers the generic acknowledgement for a command revision review', () => {
    expect(inboxModel.isAcknowledgeable(reviewItem())).toBe(false);
    expect(inboxModel.hasAnswerControls(reviewItem())).toBe(true);
    // Control: an ordinary review is still acknowledged with "Looks good".
    expect(inboxModel.isAcknowledgeable(reviewItem({ links: [] }))).toBe(true);
    expect(inboxModel.chipLinks(reviewItem())).toEqual([]);
  });
});

describe('inbox review of a command revision', () => {
  function renderControls(item: InboxItem, client = newClient()) {
    const handlers = { onAnswered: vi.fn(), onStale: vi.fn() };
    render(
      wrap(client, <InboxAnswerControls item={item} permission={permission} handlers={handlers} />)
    );
    return { handlers, client };
  }

  it('keeps pasted multiline values intact and masked', async () => {
    renderControls(reviewItem());
    const input = await screen.findByLabelText(/Value for/);
    const value = SECRET + '\nsecond line\n';
    fireEvent.paste(input, { clipboardData: { getData: () => value } });
    expect(document.body.textContent).not.toContain(SECRET);
    fireEvent.click(screen.getByRole('button', { name: 'Approve this revision' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'POST')?.body).toMatchObject({
        secrets: { READER_KEY: value },
      })
    );
  });

  it('shows the exact revision, approves it with the secret and keeps the value out of caches', async () => {
    const { handlers, client } = renderControls(reviewItem());
    const review = await screen.findByTestId('inbox-command-revision');
    // Exact commands, setup, timeouts, prerequisites, secret label, rules, warning and diff.
    expect(within(review).getByText(`node 'scripts/check sample.mjs'`)).toBeTruthy();
    expect(within(review).getByText('pnpm install --frozen-lockfile')).toBeTruthy();
    expect(within(review).getByText('10 min')).toBeTruthy();
    expect(within(review).getAllByText('READER_KEY').length).toBeGreaterThan(0);
    expect(within(review).getByText(/Runs from the project root/)).toBeTruthy();
    expect(within(review).getByText(/clean Git commit/)).toBeTruthy();
    expect(within(review).getByTestId('approved-commands-trust-warning')).toBeTruthy();
    expect(within(review).getByTestId('command-revision-diff-summary').textContent).toBe(
      '4 changes from the approved revision.'
    );
    expect(within(review).getAllByText('Astra').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Looks good' })).toBeNull();

    const approve = screen.getByRole('button', { name: 'Approve this revision' });
    expect((approve as HTMLButtonElement).disabled).toBe(true);
    const input = screen.getByLabelText(/Value for/) as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: SECRET } });
    fireEvent.click(approve);

    await waitFor(() => expect(handlers.onAnswered).toHaveBeenCalled());
    const post = calls.find((c) => c.method === 'POST');
    expect(post).toEqual({
      method: 'POST',
      path: VIEW_PATH,
      body: {
        action: 'approve',
        revisionId: revision().id,
        secrets: { READER_KEY: SECRET },
        outputReturned: true,
      },
    });
    // The generic answer route is never used to approve commands.
    expect(calls.some((c) => c.path.endsWith('/answer'))).toBe(false);
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data)
      )
    ).not.toContain(SECRET);
  });

  it('refuses to decide when the link does not name the pending revision', async () => {
    renderControls(
      reviewItem({ links: [{ kind: 'command_revision', id: ACTIVE.id, label: 'Review commands' }] })
    );
    expect(await screen.findByText('This revision is already approved.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve this revision' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Looks good' })).toBeNull();
  });

  it('declines through the commands endpoint', async () => {
    postResult = () => view({ pending: null });
    const { handlers } = renderControls(reviewItem());
    fireEvent.click(await screen.findByRole('button', { name: 'Decline' }));
    await waitFor(() =>
      expect(handlers.onAnswered).toHaveBeenCalledWith('Declined. The agent has been told.')
    );
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      action: 'decline',
      revisionId: revision().id,
    });
  });

  it('keeps an ordinary review on "Looks good" (control)', async () => {
    renderControls(reviewItem({ links: [] }));
    expect(await screen.findByRole('button', { name: 'Looks good' })).toBeTruthy();
    expect(calls.some((c) => c.path === VIEW_PATH)).toBe(false);
  });
});

describe('chat Commands panel', () => {
  function renderDrawer(client = newClient()) {
    const onClose = vi.fn();
    const { unmount } = render(
      wrap(client, <ApprovedCommandsDrawer projectId="p1" sessionId="s1" onClose={onClose} />)
    );
    return { client, onClose, unmount };
  }

  it('restores keyboard focus when the commands drawer unmounts', async () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    try {
      opener.focus();
      const { unmount } = renderDrawer();
      await screen.findByTestId('approved-commands-panel');
      expect(document.activeElement).not.toBe(opener);
      unmount();
      expect(document.activeElement).toBe(opener);
    } finally {
      opener.remove();
    }
  });

  it('shows pending review, the active grant with blocked reasons, and runs', async () => {
    renderDrawer();
    await screen.findByTestId('approved-commands-panel');
    expect(
      within(screen.getByTestId('approved-commands-pending')).getByText('Waiting on you')
    ).toBeTruthy();
    const active = screen.getByTestId('approved-commands-active');
    expect(within(active).getByText('Ready on aaaaaaa')).toBeTruthy();
    expect(within(active).getByText('Locked until test-export passes')).toBeTruthy();
    const runs = screen.getAllByTestId('approved-command-run');
    expect(runs).toHaveLength(1);
    expect(within(runs[0]!).getByText('All 42 tests passed')).toBeTruthy();
  });

  it('shows a keyed run’s redacted output and says what was cut or masked', async () => {
    current = view({
      runs: [
        run({
          output: 'read <[REDACTED]>',
          redacted: true,
          patternRedacted: true,
          truncated: true,
        }),
      ],
    });
    renderDrawer();
    fireEvent.click(await screen.findByRole('button', { name: 'Show output' }));
    expect(screen.getByText('read <[REDACTED]>')).toBeTruthy();
    expect(
      screen.getByText(
        'Only the end of the output was kept. The command printed its key. SAM replaced it with [REDACTED]. Text that looks like a credential was masked.'
      )
    ).toBeTruthy();
  });

  it('adds no note to output SAM did not change', async () => {
    current = view({
      runs: [run({ redacted: false, patternRedacted: false, truncated: false })],
    });
    renderDrawer();
    fireEvent.click(await screen.findByRole('button', { name: 'Show output' }));
    expect(screen.getByRole('region', { name: 'Output of test-export' }).textContent).toBe(
      'ok 42 tests'
    );
    expect(screen.queryByText(/end of the output was kept|SAM replaced|was masked/)).toBeNull();
  });

  it('cancels a running command and shows the refreshed view', async () => {
    current = view({
      pending: null,
      runs: [run({ id: 'RUN2', status: 'running', finishedAt: null })],
    });
    postResult = () =>
      view({
        pending: null,
        runs: [run({ id: 'RUN2', status: 'cancelled', message: 'Cancelled by owner' })],
      });
    renderDrawer();
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel run' }));
    await screen.findByText('Cancelled by owner');
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      action: 'cancel',
      runId: 'RUN2',
    });
    expect(screen.queryByRole('button', { name: 'Cancel run' })).toBeNull();
  });

  it('lets the confirmation own Tab and Escape without closing the drawer', async () => {
    const { onClose } = renderDrawer();
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke approval' }));
    const revoke = screen.getByRole('button', { name: 'Revoke' });
    // jsdom has no layout. ConfirmDialog checks offsetParent to skip hidden controls.
    Object.defineProperty(screen.getByRole('button', { name: 'Cancel' }), 'offsetParent', {
      value: document.body,
    });
    revoke.focus();
    fireEvent.keyDown(revoke, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull();
  });
  it('closes the confirmation when its revision is replaced', async () => {
    const { client } = renderDrawer();
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke approval' }));
    expect(screen.getByRole('button', { name: 'Revoke' })).toBeTruthy();
    current = view({ active: revision({ id: 'new' }) });
    await act(async () => {
      await client.invalidateQueries();
    });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull());
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('clears stale inbox data after deciding in chat', async () => {
    const { client } = renderDrawer();
    const key = ['auth', 'user-1', 'inbox', 'count'];
    client.setQueryData(key, 1);
    postResult = () => view({ pending: null });
    fireEvent.click(await screen.findByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(client.getQueryState(key)?.isInvalidated).toBe(true));
  });

  it('revokes only after confirmation', async () => {
    current = view({ pending: null });
    postResult = () => view({ pending: null, active: null, eligibility: {} });
    renderDrawer();
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke approval' }));
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    await screen.findByText(/No commands are approved in this chat/);
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      action: 'revoke',
      revisionId: ACTIVE.id,
    });
  });

  it('shows unavailable and refused actions without hiding the view', async () => {
    current = view({ pending: null, unavailableReason: 'This workspace runs without a VM agent.' });
    postResult = () => 'error';
    renderDrawer();
    expect((await screen.findByTestId('approved-commands-unavailable')).textContent).toContain(
      'This workspace runs without a VM agent.'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Revoke approval' }));
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    await screen.findByText('That revision is no longer pending.');
    expect(screen.getByTestId('approved-commands-active')).toBeTruthy();
  });

  it('read-only viewers see the review but cannot decide', async () => {
    current = view({ canDecide: false });
    renderDrawer();
    await screen.findByTestId('pending-command-revision');
    expect(screen.getByText(/Waiting for the person who owns this chat/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve this revision' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Revoke approval' })).toBeNull();
  });
});

describe('Commands tool in the session rail', () => {
  const session = {
    id: 's1',
    workspaceId: 'ws-1',
    taskId: null,
    topic: 'Exporter',
    status: 'active',
    messageCount: 1,
    startedAt: Date.now(),
    endedAt: null,
    createdAt: Date.now(),
  } as never;

  function renderTools() {
    const client = newClient();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const rendered = renderHook(
      () =>
        useSessionTools({
          projectId: 'p1',
          session,
          sessionState: 'active',
          taskEmbed: null,
          unresolvedCommentCount: 0,
          needsAttentionCommentCount: 0,
        }),
      { wrapper }
    );
    return Object.assign(rendered, { client });
  }

  it('appears with an amber badge when a revision waits on this viewer, and opens the panel', async () => {
    const { result } = renderTools();
    await waitFor(() =>
      expect(result.current.actions.find((a) => a.id === 'commands')?.badgeNeedsAttention).toBe(
        true
      )
    );
    expect(result.current.commandsOpen).toBe(false);
    act(() => result.current.selectTool('commands'));
    expect(result.current.commandsOpen).toBe(true);
    act(() => result.current.closeCommands());
    expect(result.current.commandsOpen).toBe(false);
  });

  it('is hidden when the feature is off for the installation (404)', async () => {
    current = null;
    const { result } = renderTools();
    await waitFor(() => expect(calls.some((c) => c.path === VIEW_PATH)).toBe(true));
    // Liveness: the rail still offers its other tools.
    expect(result.current.actions.some((a) => a.id === 'details')).toBe(true);
    expect(result.current.actions.some((a) => a.id === 'commands')).toBe(false);
  });

  it('stays hidden, without crashing the chat, when the server answers with something that is not a view', async () => {
    current = {} as ApprovedCommandsView;
    const { result, client } = renderTools();
    // Wait until the malformed answer has settled into the query, so the rail rendered with it.
    await waitFor(() =>
      expect(
        client
          .getQueryCache()
          .findAll({ queryKey: ['auth'] })
          .some((q) => q.state.status !== 'pending')
      ).toBe(true)
    );
    expect(result.current.actions.some((a) => a.id === 'details')).toBe(true);
    expect(result.current.actions.some((a) => a.id === 'commands')).toBe(false);
  });

  it('is hidden for a chat with nothing proposed yet, and plain once approved', async () => {
    current = view({ active: null, pending: null, runs: [] });
    const first = renderTools();
    await waitFor(() => expect(calls.some((c) => c.path === VIEW_PATH)).toBe(true));
    expect(first.result.current.actions.some((a) => a.id === 'commands')).toBe(false);
    first.unmount();

    current = view({ pending: null });
    const second = renderTools();
    await waitFor(() =>
      expect(second.result.current.actions.some((a) => a.id === 'commands')).toBe(true)
    );
    expect(second.result.current.actions.find((a) => a.id === 'commands')?.badge).toBeUndefined();
  });
});
