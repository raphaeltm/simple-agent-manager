import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { projectMembersRoutes } from '../../../src/routes/projects/members';
import {
  makeMember,
  makeNode,
  makeProject,
  makeTask,
  makeTrigger,
  offboardingSelect,
} from './project-members-offboarding-fixtures';

const mocks = vi.hoisted(() => ({
  currentUserId: 'owner-user',
  requireProjectCapability: vi.fn(),
}));

vi.mock('drizzle-orm/d1');
vi.mock('../../../src/middleware/auth', () => ({
  // Agent sign-in session guards: inert for these ordinary-session route tests.
  rejectAgentSignInSession: () => async (_c: unknown, next: () => Promise<void>) => next(),
  assertNotAgentSignInSession: () => undefined,

  getUserId: () => mocks.currentUserId,
}));
vi.mock('../../../src/middleware/project-auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/middleware/project-auth')>();
  return {
    ...actual,
    requireProjectCapability: mocks.requireProjectCapability,
  };
});

type QueryResult = unknown[];

describe('project member offboarding preview', () => {
  let app: Hono<{ Bindings: Env }>;
  let selectResults: QueryResult[];
  let executionPrincipalMembers: QueryResult;
  let insertedRows: Array<{ table: unknown; values: unknown }>;
  let updatedRows: Array<{ table: unknown; values: Record<string, unknown> }>;

  const env = {
    DATABASE: {} as D1Database,
    DEFAULT_TASK_AGENT_TYPE: 'claude-code',
  } as Env;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.currentUserId = 'owner-user';
    mocks.requireProjectCapability.mockResolvedValue({
      ...makeProject(),
      defaultProvider: 'hetzner',
      defaultLocation: null,
    });
    selectResults = [];
    // Active members available as a trigger execution principal. Overridden by
    // the case that asserts reattach is withheld when none remain.
    executionPrincipalMembers = [
      { userId: 'owner-user', role: 'owner', status: 'active' },
      { userId: 'departing-user', role: 'admin', status: 'active' },
    ];
    insertedRows = [];
    updatedRows = [];

    const mockDb = {
      select: offboardingSelect(
        () => selectResults.shift() ?? [],
        () => executionPrincipalMembers
      ),
      update: vi.fn((table: unknown) => ({
        set: vi.fn((values: Record<string, unknown>) => {
          updatedRows.push({ table, values });
          const updateChain = {
            where: vi.fn(() => updateChain),
            then: (resolve: () => unknown) => Promise.resolve(undefined).then(resolve),
          };
          return updateChain;
        }),
      })),
      insert: vi.fn((table: unknown) => ({
        values: vi.fn((values: unknown) => {
          insertedRows.push({ table, values });
          return Promise.resolve(undefined);
        }),
      })),
    };
    (drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(mockDb);

    app = new Hono<{ Bindings: Env }>();
    app.onError((err, c) => {
      const appError = err as { statusCode?: number; error?: string; message?: string };
      if (typeof appError.statusCode === 'number' && typeof appError.error === 'string') {
        return c.json({ error: appError.error, message: appError.message }, appError.statusCode);
      }
      return c.json({ error: 'INTERNAL_ERROR', message: err.message }, 500);
    });
    app.route('/api/projects', projectMembersRoutes);
  });

  it('requires ownership transfer before previewing the sole owner', async () => {
    selectResults = [[makeMember('owner-user', 'owner')]];

    const response = await app.request(
      '/api/projects/proj-1/members/owner-user/offboarding-preview',
      { method: 'POST' },
      env
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: 'last_owner_requires_transfer',
    });
    expect(mocks.requireProjectCapability).toHaveBeenCalledWith(
      expect.anything(),
      'proj-1',
      'owner-user',
      'member:manage'
    );
    expect(insertedRows).toHaveLength(0);
  });

  it('persists a preview plan for live personal-backed resources without leaking secrets', async () => {
    const node = makeNode();
    selectResults = [
      [makeMember('owner-user', 'owner'), makeMember('departing-user', 'admin')],
      [
        {
          attachmentId: 'attach-remaining-agent',
          consumerKind: 'agent',
          consumerTarget: 'claude-code',
          configurationId: 'config-remaining-agent',
          configurationOwnerId: 'owner-user',
          credentialOwnerId: 'owner-user',
        },
      ],
      [makeTrigger()],
      [
        makeTask({
          id: 'task-running',
          title: 'Investigate prod issue',
          status: 'running',
          startedAt: '2026-07-05T00:00:00.000Z',
        }),
      ],
      [{ workspaceId: 'workspace-1', workspaceName: 'Main workspace', node }],
      [],
      [
        {
          attachment: {
            id: 'attach-departing-compute',
            configurationId: 'config-departing-compute',
            consumerKind: 'compute',
            consumerTarget: 'hetzner',
            userId: 'departing-user',
            projectId: 'proj-1',
            isActive: true,
            createdAt: '2026-07-05T00:00:00.000Z',
            updatedAt: '2026-07-05T00:00:00.000Z',
          },
          configurationName: 'Departing Hetzner',
          configurationOwnerId: 'departing-user',
          credentialOwnerId: 'departing-user',
          encryptedToken: 'must-not-leak',
        },
      ],
    ];

    const response = await app.request(
      '/api/projects/proj-1/members/departing-user/offboarding-preview',
      { method: 'POST' },
      env
    );

    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({
      projectId: 'proj-1',
      memberUserId: 'departing-user',
      canApply: false,
      requiresHumanDecision: true,
      summary: {
        breakAndFlag: 4,
        reattachAvailable: 0,
        blockingTeardown: 2,
      },
    });
    expect(body.offboardingPlanId).toMatch(/^off_/);
    expect(
      body.resources.map((resource: { resourceKind: string }) => resource.resourceKind)
    ).toEqual(['trigger', 'task_tree', 'node', 'project_attachment']);
    expect(
      body.resources.every(
        (resource: { recommendedAction: string }) => resource.recommendedAction === 'break_and_flag'
      )
    ).toBe(true);
    expect(JSON.stringify(body)).not.toContain('must-not-leak');

    expect(updatedRows).toContainEqual({
      table: schema.projectMemberOffboardingPlans,
      values: { status: 'expired' },
    });
    expect(insertedRows[0]).toMatchObject({
      table: schema.projectMemberOffboardingPlans,
      values: expect.objectContaining({
        id: body.offboardingPlanId,
        projectId: 'proj-1',
        memberUserId: 'departing-user',
        requestedBy: 'owner-user',
        status: 'preview',
      }),
    });
    expect(insertedRows[1]).toMatchObject({
      table: schema.projectMemberOffboardingResourceActions,
      values: expect.arrayContaining([
        expect.objectContaining({
          planId: body.offboardingPlanId,
          resourceKind: 'trigger',
          resourceId: 'trigger-personal',
          recommendedAction: 'break_and_flag',
        }),
      ]),
    });
  });

  it('offers project reattachment only when remaining active project coverage exists', async () => {
    selectResults = [
      [makeMember('owner-user', 'owner'), makeMember('departing-user', 'admin')],
      [
        {
          attachmentId: 'attach-remaining-agent',
          consumerKind: 'agent',
          consumerTarget: 'claude-code',
          configurationId: 'config-remaining-agent',
          configurationOwnerId: 'owner-user',
          credentialOwnerId: 'owner-user',
        },
        {
          attachmentId: 'attach-remaining-compute',
          consumerKind: 'compute',
          consumerTarget: 'hetzner',
          configurationId: 'config-remaining-compute',
          configurationOwnerId: 'owner-user',
          credentialOwnerId: 'owner-user',
        },
      ],
      [makeTrigger()],
      [],
      [],
      [],
      [],
    ];

    const response = await app.request(
      '/api/projects/proj-1/members/departing-user/offboarding-preview',
      { method: 'POST' },
      env
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.summary).toMatchObject({ breakAndFlag: 0, reattachAvailable: 1 });
    expect(body.resources[0]).toMatchObject({
      resourceKind: 'trigger',
      recommendedAction: 'reattach_to_project',
      availableActions: ['reattach_to_project', 'break_and_flag', 'defer_removal'],
    });
  });

  it('uses the configured preview plan TTL when persisting the plan expiry', async () => {
    selectResults = [
      [makeMember('owner-user', 'owner'), makeMember('departing-user', 'admin')],
      [],
      [],
      [],
      [],
      [],
      [],
    ];

    const response = await app.request(
      '/api/projects/proj-1/members/departing-user/offboarding-preview',
      { method: 'POST' },
      { ...env, PROJECT_OFFBOARDING_PLAN_TTL_SECONDS: '120' }
    );

    expect(response.status).toBe(200);
    const planInsert = insertedRows.find(
      (row) => row.table === schema.projectMemberOffboardingPlans
    );
    const values = planInsert?.values as { createdAt: string; expiresAt: string } | undefined;
    expect(values).toBeDefined();
    if (!values) throw new Error('Expected offboarding plan insert');
    expect(new Date(values.expiresAt).getTime() - new Date(values.createdAt).getTime()).toBe(
      120_000
    );
  });
});
