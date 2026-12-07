import type {
  InboxAnswerSpec,
  InboxItem,
  InboxItemKind,
  InboxStore,
} from '@simple-agent-manager/shared';

/**
 * PROTOTYPE ONLY (never merge to main). Stress-test inbox for batch filtering and archiving:
 * ~90 items over 8 projects, every kind, ages from minutes to weeks, stacks, long and hostile
 * text, items the viewer cannot act on, and items an agent is paused on.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const PROJECTS = [
  { id: 'p-sam', name: 'SAM' },
  { id: 'p-site', name: 'Marketing site' },
  { id: 'p-billing', name: 'Billing service' },
  { id: 'p-mobile', name: 'Mobile app (React Native) — legacy monorepo migration workstream' },
  { id: 'p-infra', name: 'Infra' },
  { id: 'p-docs', name: 'Docs' },
  { id: 'p-x', name: 'X' },
  { id: 'p-emoji', name: '🚀 Launch 🎉' },
] as const;

type ProjectId = (typeof PROJECTS)[number]['id'];

const STORE_FOR_KIND: Record<InboxItemKind, InboxStore> = {
  question: 'ask',
  review: 'ask',
  result: 'ask',
  task: 'ask',
  error: 'ask',
  permission: 'attention',
  form: 'attention',
  url: 'attention',
  secret: 'secret',
  approval: 'approval',
};

function specFor(kind: InboxItemKind, n: number): InboxAnswerSpec {
  switch (kind) {
    case 'question':
      return n % 2
        ? { type: 'options', options: ['Yes', 'No'], allowText: true }
        : { type: 'text' };
    case 'permission':
    case 'form':
    case 'url':
      return { type: 'interaction', interactionId: `int-${n}`, interactionKind: kind };
    case 'secret':
      return { type: 'secret', envKey: 'STRIPE_API_KEY', requestId: `sr-${n}` };
    case 'approval':
      return {
        type: 'approval',
        action: 'restart_vm_agent',
        targetType: 'node',
        targetId: `node-${n}`,
      };
    case 'error':
      return {
        type: 'actions',
        actions: [
          { id: 'retry', label: 'Retry' },
          { id: 'open_chat', label: 'Open chat' },
        ],
      };
    default:
      return { type: 'acknowledge' };
  }
}

interface Seed {
  kind: InboxItemKind;
  project: ProjectId;
  title: string;
  ageMs: number;
  topic?: string | null;
  stack?: string;
  state?: InboxItem['agentState'];
  blocking?: boolean;
  canAct?: boolean;
  withAgent?: boolean;
  body?: string;
  failures?: number;
  /** Live requests expire on their own (defaults: permissions and sign-in links 30 min in a
   * task, secrets 24 h, Operations approvals 1 h); null for asks. */
  lifetimeMs?: number;
}

const LONG =
  'Agent finished the dependency audit across all 14 workspaces and found that the lockfile for packages/providers pins an older undici with a known request-smuggling advisory; it opened a PR that bumps it, regenerates the lockfile, and reruns the provider contract tests, all green except one flaky Scaleway timeout that it retried twice';

const seeds: Seed[] = [
  // Paused agents (blocking) — the things that genuinely need you.
  {
    kind: 'question',
    project: 'p-sam',
    title: 'Should the warm pool timeout stay at 30 minutes or drop to 10 for staging?',
    ageMs: 12 * MIN,
    state: 'waiting',
    blocking: true,
    topic: 'Warm pool tuning',
  },
  {
    kind: 'permission',
    project: 'p-sam',
    title: 'Allow running `pnpm quality:cloudflare-cost` with the production debugging token?',
    ageMs: 12 * MIN,
    lifetimeMs: 30 * MIN,
    state: 'waiting',
    blocking: true,
    topic: 'Cost check',
  },
  {
    kind: 'secret',
    project: 'p-billing',
    title: 'Paste a Stripe test-mode API key so the webhook replay test can run',
    ageMs: 3 * HOUR,
    lifetimeMs: DAY,
    state: 'waiting',
    blocking: true,
    topic: 'Webhook replay',
  },
  {
    kind: 'approval',
    project: 'p-infra',
    title: 'Approve restarting the VM agent on node prod-fsn1-07',
    ageMs: 25 * MIN,
    lifetimeMs: HOUR,
    state: 'waiting',
    blocking: true,
    topic: 'Node triage',
  },
  {
    kind: 'question',
    project: 'p-mobile',
    title: 'Keep Expo SDK 49 for the migration branch, or jump straight to 52?',
    ageMs: 26 * HOUR,
    state: 'waiting',
    blocking: true,
    topic: 'RN migration plan',
  },
  {
    kind: 'url',
    project: 'p-docs',
    title: 'Sign in to Vercel so the docs preview can deploy',
    ageMs: 20 * MIN,
    lifetimeMs: 30 * MIN,
    state: 'waiting',
    blocking: true,
    topic: 'Docs preview',
  },

  // A busy chat that files a stack of results.
  ...Array.from({ length: 6 }, (_, i): Seed => ({
    kind: 'result',
    project: 'p-sam',
    title:
      [
        'Weekly queue reconciliation finished: 19 PRs waiting on 2 operator items',
        'PR Shepherd closed 3 superseded PRs and kept their branches',
        'Changelog for the week is drafted',
        'Staging lease queue is clear',
        'Dependency audit found nothing new',
        'Nightly cost report: Durable Object duration flat week over week',
      ][i] ?? 'Result',
    ageMs: (i + 1) * 9 * HOUR,
    state: 'finished',
    topic: 'PR Shepherd',
    stack: 'stack-shepherd',
  })),

  // Lots of old results from finished agents — the bulk of the clutter.
  ...Array.from({ length: 28 }, (_, i): Seed => {
    const projects: ProjectId[] = [
      'p-sam',
      'p-site',
      'p-billing',
      'p-infra',
      'p-docs',
      'p-mobile',
      'p-emoji',
      'p-x',
    ];
    const titles = [
      'Daily blog post drafted and opened as a PR',
      'Fixed the flaky provider contract test',
      'Bumped undici across the monorepo',
      LONG,
      'Investigated the 502s on /api/projects: a single bad row, now skipped',
      'Done',
      'Rebuilt the docs search index',
      'Shipped the pricing page copy tweaks',
      'Weekly Hetzner spend is 4% under budget',
      'Merged #3041 and production deploy succeeded',
    ];
    return {
      kind: 'result',
      project: projects[i % projects.length] ?? 'p-sam',
      title: titles[i % titles.length] ?? 'Result',
      ageMs: (i + 2) * 13 * HOUR,
      state: 'finished',
      topic: i % 3 ? `Task ${i + 1}` : null,
    };
  }),

  // Reviews.
  ...Array.from({ length: 10 }, (_, i): Seed => ({
    kind: 'review',
    project:
      (['p-site', 'p-sam', 'p-docs', 'p-billing', 'p-emoji'] as ProjectId[])[i % 5] ?? 'p-sam',
    title:
      [
        'Check the new landing page hero on mobile',
        'Review the inbox side-chat design PDF',
        'Look over the self-hosting guide rewrite',
        'Does this invoice email read OK? <script>alert("x")</script>',
        'Launch tweet thread draft 🧵',
      ][i % 5] ?? 'Review',
    ageMs: (i + 1) * 20 * HOUR,
    state: i % 3 === 0 ? 'working' : 'finished',
    topic: `Review ${i + 1}`,
  })),

  // Human tasks; two assigned to the team where someone else already took them.
  ...Array.from({ length: 7 }, (_, i): Seed => ({
    kind: 'task',
    project: (['p-infra', 'p-sam', 'p-billing'] as ProjectId[])[i % 3] ?? 'p-infra',
    title:
      [
        'Rotate the production R2 token (expired)',
        'Add the staging Health Check header in Cloudflare',
        'Renew the Stripe webhook signing secret',
      ][i % 3] ?? 'Task',
    ageMs: (i + 1) * DAY,
    state: 'working',
    canAct: i !== 4 && i !== 6,
    topic: 'Operator steps',
  })),

  // SAM system problems, many repeating and stale.
  ...Array.from({ length: 16 }, (_, i): Seed => ({
    kind: 'error',
    project: (['p-sam', 'p-mobile', 'p-x', 'p-site'] as ProjectId[])[i % 4] ?? 'p-sam',
    title:
      [
        'A task failed to start: no node with capacity',
        'The agent stopped unexpectedly (out of memory)',
        'Scheduled wake-up could not reach its chat',
        'Workspace provisioning timed out after 15 minutes',
      ][i % 4] ?? 'Problem',
    ageMs: (i + 1) * 17 * HOUR,
    state: i % 2 ? 'not_started' : 'unknown',
    failures: (i % 5) + 1,
    topic: null,
  })),

  // Open questions from agents that kept working.
  ...Array.from({ length: 9 }, (_, i): Seed => ({
    kind: 'question',
    project: (['p-site', 'p-docs', 'p-billing'] as ProjectId[])[i % 3] ?? 'p-site',
    title:
      [
        'Which screenshot should lead the blog post?',
        'Is "self-hosted Cloudflare" the right wording here?',
        'Prefer monthly or annual examples in the pricing docs?',
      ][i % 3] ?? 'Question',
    ageMs: (i + 1) * 30 * HOUR,
    state: 'working',
    withAgent: i === 2,
    topic: `Question thread ${i + 1}`,
  })),
  { kind: 'question', project: 'p-x', title: '?', ageMs: 4 * DAY, state: 'finished', topic: 'x' },
];

export function buildMockInbox(now: number): InboxItem[] {
  return seeds.map((seed, n) => {
    const project = PROJECTS.find((p) => p.id === seed.project);
    const created = new Date(now - seed.ageMs).toISOString();
    return {
      ref: `ask:mock-${n}`,
      store: STORE_FOR_KIND[seed.kind],
      kind: seed.kind,
      projectId: seed.project,
      projectName: project?.name ?? null,
      sessionId: `chat-${n}`,
      topic: seed.topic === undefined ? `Chat ${n}` : seed.topic,
      taskId: `task-${n}`,
      stackKey: seed.stack ?? `solo-${n}`,
      title: seed.title,
      body: seed.body ?? null,
      blocking: seed.blocking ?? false,
      agentState: seed.state ?? 'unknown',
      status: 'open',
      createdAt: created,
      updatedAt: created,
      failureCount: seed.kind === 'error' ? (seed.failures ?? 1) : null,
      expiresAt: seed.lifetimeMs
        ? new Date(now - seed.ageMs + seed.lifetimeMs).toISOString()
        : null,
      dueAt: null,
      answerSpec: specFor(seed.kind, n),
      links: [],
      canAct: seed.canAct ?? true,
      canReply: true,
      withAgent: seed.withAgent ?? false,
      latestReply: null,
      untrustedContent: true,
    } satisfies InboxItem;
  });
}
