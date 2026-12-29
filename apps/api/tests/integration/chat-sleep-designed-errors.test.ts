/** Real combined app + real SQL + real sleep service; only external planes are faked. */
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/env';
import { log } from '../../src/lib/logger';
import { isSafeSleepDeferral } from '../../src/services/session-sleep';
import { SessionSleepError } from '../../src/services/session-sleep-errors';

const {
  sleepBoundaryMocks: mocks,
  createSessionSleepFixture,
  SLEEP_START: START,
} = await vi.hoisted(() => import('../helpers/session-sleep-fixture'));

vi.mock('../../src/middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/middleware/auth')>()),
  getUserId: () => 'user-1',
  requireAuth: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requireApproved: () => async (_c: unknown, next: () => Promise<void>) => next(),
}));

vi.mock('@cloudflare/sandbox', () => ({ Sandbox: class {} }));
vi.mock('../../src/services/jwt', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/jwt')>()),
  signNodeManagementToken: vi.fn(async () => ({ token: 'fixture-management-token' })),
}));
vi.mock('../../src/services/workspace-callback-token-binding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/workspace-callback-token-binding')>()),
  mintWorkspaceCallbackTokenForNodeDelivery: vi.fn(async () => null),
}));
const realNodeAgent = await vi.importActual<typeof import('../../src/services/node-agent')>(
  '../../src/services/node-agent'
);
const realSnapshots = await vi.importActual<
  typeof import('../../src/services/node-agent-session-snapshots')
>('../../src/services/node-agent-session-snapshots');

const { app } = await import('../../src/index');

const RUNTIMES = ['vm', 'cf-container'] as const;

describe('chat sleep designed outcomes through the combined app', () => {
  let fixture: ReturnType<typeof createSessionSleepFixture>;
  let sqlite: Database.Database;
  let env: Env;
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fixture = createSessionSleepFixture('in_progress', () => ({
      activity: 'idle',
      activityAt: START.getTime() - 60_000,
    }));
    ({ sqlite, env } = fixture);
    Object.assign(env, {
      BASE_DOMAIN: 'example.test',
      NODE_AGENT_BACKGROUND_REQUEST_TIMEOUT_MS: '5000',
    });
    sqlite.prepare("UPDATE projects SET user_id = 'user-1' WHERE id = 'project-1'").run();
    sqlite
      .prepare(
        `INSERT INTO project_members (project_id, user_id, role, status)
      VALUES ('project-1', 'user-1', 'owner', 'active')`
      )
      .run();
    mocks.getSessionAccess.mockImplementation(async () => ({
      session: { id: 'chat-1', status: fixture.sessionStatus, createdByUserId: 'user-1' },
      access: {
        found: true,
        ownerUserId: 'user-1',
        sessionStatus: fixture.sessionStatus,
        role: 'owner',
        grant: null,
      },
    }));
    errorLog = vi.spyOn(log, 'error');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fixture.dispose();
  });

  async function post() {
    return app.request(
      'https://api.example.test/api/projects/project-1/sessions/chat-1/sleep',
      { method: 'POST' },
      env,
      { waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} }
    );
  }

  async function expectRefusal(message: string, status = 409, code = 'CONFLICT') {
    const response = await post();
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: code, message });
    expect(errorLog).not.toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(mocks.sleepVmAgentContainer).not.toHaveBeenCalled();
  }

  it('sleeps normally and releases compute (200 control)', async () => {
    const response = await post();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: 'sleeping',
      workspaceId: 'workspace-1',
      chatSessionId: 'chat-1',
      snapshotExpiresAt: expect.any(String),
    });
    expect(sqlite.prepare("SELECT status FROM workspaces WHERE id = 'workspace-1'").get()).toEqual({
      status: 'sleeping',
    });
    expect(mocks.stopWorkspaceOnNode).toHaveBeenCalledOnce();
    expect(mocks.stopComputeTracking).toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
    expect((await post()).status).toBe(200);
  });

  it.each(['vm', 'cf-container'] as const)(
    'finishes %s sleep after browser disconnect, beyond the HTTP grace, without a sweep',
    async (runtime) => {
      sqlite.prepare('UPDATE nodes SET runtime = ?').run(runtime);
      const controller = new AbortController();
      let releaseStop!: () => void;
      let stopEntered!: () => void;
      const stopping = new Promise<void>((resolve) => {
        stopEntered = resolve;
      });
      const stopGate = new Promise<void>((resolve) => {
        releaseStop = resolve;
      });
      const stop = runtime === 'vm' ? mocks.stopWorkspaceOnNode : mocks.sleepVmAgentContainer;
      stop.mockImplementation(async () => {
        stopEntered();
        await stopGate;
      });
      let releaseFinalization!: () => void;
      let sleepingEntered!: () => void;
      const sleeping = new Promise<void>((resolve) => {
        sleepingEntered = resolve;
      });
      const finalizationGate = new Promise<void>((resolve) => {
        releaseFinalization = resolve;
      });
      const publishSleeping = mocks.sleepSession.getMockImplementation()!;
      mocks.sleepSession.mockImplementation(async (...args) => {
        const result = await publishSleeping(...args);
        sleepingEntered();
        await finalizationGate;
        return result;
      });
      // Node's Request.abort does not cancel JavaScript. Model the Workers I/O
      // lifetime at the D1 boundary: after disconnect only a retained DO operation
      // can use the binding. The route, DO RPC method and sleep service are real;
      // SQLite evaluates their real finalization predicates. Staging proves the
      // platform cancellation/retention behavior against a real disconnected browser.
      const batch = env.DATABASE.batch.bind(env.DATABASE);
      env.DATABASE.batch = (async (...args: Parameters<typeof batch>) => {
        if (controller.signal.aborted && fixture.retainedSleep.length === 0)
          throw new DOMException('Invocation cancelled', 'AbortError');
        return batch(...args);
      }) as typeof batch;
      const response = app.request(
        new Request('https://api.example.test/api/projects/project-1/sessions/chat-1/sleep', {
          method: 'POST',
          signal: controller.signal,
        }),
        undefined,
        env,
        { waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} }
      );
      await Promise.race([stopping, sleeping]);
      // The stop is in flight: the UI's canonical status must remain honest.
      expect(fixture.sessionStatus).toBe('active');
      expect(sqlite.prepare('SELECT sleep_status FROM session_snapshots').get()).toEqual({
        sleep_status: 'stopping',
      });
      releaseStop();
      await sleeping;
      expect(fixture.sessionStatus).toBe('sleeping');
      controller.abort();
      await vi.advanceTimersByTimeAsync(31_000);
      releaseFinalization();
      await Promise.all(fixture.retainedSleep);
      expect((await response).status).toBe(200);
      expect(fixture.retainedSleep).toHaveLength(1);
      expect(stop).toHaveBeenCalledOnce();
      expect(sqlite.prepare('SELECT status FROM workspaces').get()).toEqual({ status: 'sleeping' });
      expect(sqlite.prepare('SELECT status FROM agent_sessions').get()).toEqual({
        status: 'sleeping',
      });
      expect(
        sqlite.prepare('SELECT sleep_status, sleeping_at FROM session_snapshots').get()
      ).toEqual({
        sleep_status: 'sleeping',
        sleeping_at: expect.any(String),
      });
      if (runtime === 'vm') expect(mocks.stopComputeTracking).toHaveBeenCalledOnce();
      expect(fixture.sessionStatus).toBe('sleeping');
      expect(errorLog).not.toHaveBeenCalled();
    }
  );

  it('reports a foreign sleep claim as a conflict', async () => {
    sqlite
      .prepare(
        `UPDATE session_snapshots SET workspace_id = 'workspace-1', node_id = 'node-1',
      agent_session_id = 'agent-1', runtime = 'vm', status = 'available',
      sleep_status = 'preparing', sleep_claim_id = 'another-owner', sleep_claimed_at = ?`
      )
      .run(START.toISOString());
    await expectRefusal('Sleep is already in progress. Wait a moment and try again.');
    expect(sqlite.prepare('SELECT sleep_claim_id FROM session_snapshots').get()).toEqual({
      sleep_claim_id: 'another-owner',
    });
  });

  it('reports no agent session as a documented conflict', async () => {
    sqlite.prepare('DELETE FROM agent_sessions').run();
    await expectRefusal(
      'This workspace has no agent session to save. Start an agent before trying to sleep.'
    );
  });

  it('reports a capture still waiting for acceptance after the configured window', async () => {
    mocks.hibernateAgentSessionOnNode.mockResolvedValue({ status: 'pending', accepted: false });
    const pending = expectRefusal(
      'The workspace snapshot is still being saved. Wait a moment and try again.'
    );
    await vi.advanceTimersByTimeAsync(1100);
    await pending;
  });

  it.each(RUNTIMES)(
    'waits out the save after a turn, then sleeps on its own final save (%s)',
    async (runtime) => {
      sqlite.prepare('UPDATE nodes SET runtime = ?').run(runtime);
      const finalSave = mocks.hibernateAgentSessionOnNode.getMockImplementation()!;
      const row = () =>
        sqlite.prepare('SELECT snapshot_generation, sleep_status FROM session_snapshots').get();
      const afterTurnSave = (set: string) =>
        sqlite
          .prepare(`UPDATE session_snapshots SET ${set} WHERE chat_session_id = 'chat-1'`)
          .run();
      const steps: string[] = [];
      let finishFinalSave!: () => void;
      const stop = runtime === 'vm' ? mocks.stopWorkspaceOnNode : mocks.sleepVmAgentContainer;
      stop.mockImplementation(async () => void steps.push('stop'));
      mocks.hibernateAgentSessionOnNode
        .mockImplementationOnce(async () => {
          afterTurnSave("capture_generation = 'after-turn'");
          return { status: 'pending', accepted: false };
        })
        .mockImplementationOnce(async (...args) => {
          // SAM has just read the running save. It finishes, and the final save is accepted.
          await finalSave(...args);
          afterTurnSave(
            ['snapshot_generation', 'home_r2_key', 'manifest_r2_key']
              .map(
                (column) =>
                  `${column} = replace(${column}, 'generation-final-chat-1', 'after-turn')`
              )
              .join(', ')
          );
          finishFinalSave = () => {
            steps.push('final save');
            void finalSave(...args);
          };
          // The agent registers the final save a moment later: at the latest while SAM checks files.
          const register = () => void afterTurnSave("capture_generation = 'final'");
          const timer = setTimeout(register, 5);
          const head = mocks.r2Head.getMockImplementation()!;
          mocks.r2Head.mockImplementationOnce((key: string) => {
            if (steps.length === 0) {
              clearTimeout(timer);
              register();
            }
            return head(key);
          });
          return { status: 'pending', accepted: true };
        });

      const pending = post();
      await vi.waitFor(() => expect(finishFinalSave).toBeDefined());
      await vi.advanceTimersByTimeAsync(50);
      expect(steps).toEqual([]);
      finishFinalSave();
      await vi.advanceTimersByTimeAsync(50);

      expect((await pending).status).toBe(200);
      expect(steps).toEqual(['final save', 'stop']);
      expect(row()).toEqual({
        snapshot_generation: 'generation-final-chat-1',
        sleep_status: 'sleeping',
      });
      expect(errorLog).not.toHaveBeenCalled();
    }
  );

  it.each(RUNTIMES)(
    'does not take the failure of the save after a turn for its own (%s)',
    async (runtime) => {
      sqlite.prepare('UPDATE nodes SET runtime = ?').run(runtime);
      const finalSave = mocks.hibernateAgentSessionOnNode.getMockImplementation()!;
      const setSave = (set: string) =>
        sqlite
          .prepare(`UPDATE session_snapshots SET ${set} WHERE chat_session_id = 'chat-1'`)
          .run();
      setSave(
        "snapshot_generation = 'earlier', capture_generation = 'after-turn', capture_error = 'upload failed'"
      );
      mocks.hibernateAgentSessionOnNode.mockImplementationOnce(async (...args) => {
        setTimeout(() => void finalSave(...args), 20);
        return { status: 'pending', accepted: true };
      });

      const pending = post();
      await vi.advanceTimersByTimeAsync(200);

      expect((await pending).status).toBe(200);
      expect(sqlite.prepare('SELECT snapshot_generation FROM session_snapshots').get()).toEqual({
        snapshot_generation: 'generation-final-chat-1',
      });
    }
  );

  it.each(RUNTIMES)('gives up on an earlier save that no longer moves (%s)', async (runtime) => {
    sqlite.prepare('UPDATE nodes SET runtime = ?').run(runtime);
    env.SESSION_SNAPSHOT_PROGRESS_IDLE_TIMEOUT_MS = '100';
    mocks.hibernateAgentSessionOnNode.mockResolvedValue({ status: 'pending', accepted: false });

    const pending = post();
    await vi.advanceTimersByTimeAsync(300);

    expect((await pending).status).toBe(409);
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(mocks.sleepVmAgentContainer).not.toHaveBeenCalled();
  });

  it.each(RUNTIMES)(
    'reports a sleep cancelled by a new message as retryable (%s)',
    async (runtime) => {
      sqlite.prepare('UPDATE nodes SET runtime = ?').run(runtime);
      const head = mocks.r2Head.getMockImplementation()!;
      mocks.r2Head.mockImplementationOnce((key: string) => {
        // What a new message does to a sleep that has not stopped anything yet.
        sqlite
          .prepare('UPDATE session_snapshots SET sleep_status = NULL, sleep_claim_id = NULL')
          .run();
        return head(key);
      });
      await expectRefusal(
        'Sleep was cancelled because this chat was used or saved again in the meantime. Try again when it is idle.'
      );
      expect(
        sqlite.prepare("SELECT status FROM workspaces WHERE id = 'workspace-1'").get()
      ).toEqual({
        status: 'running',
      });
    }
  );

  it('reports a slow upload at the no-progress window without a 500', async () => {
    env.SESSION_SNAPSHOT_PROGRESS_IDLE_TIMEOUT_MS = '5600';
    mocks.hibernateAgentSessionOnNode.mockResolvedValue({ status: 'pending', accepted: true });
    const pending = expectRefusal(
      'The workspace snapshot is still being saved. Wait a moment and try again.'
    );
    await vi.advanceTimersByTimeAsync(5700);
    await pending;
    expect(
      sqlite.prepare('SELECT sleep_status, sleep_episode_failures FROM session_snapshots').get()
    ).toEqual({ sleep_status: 'failed', sleep_episode_failures: 1 });
  });

  it.each(['headers', 'body'] as const)(
    'reports a real hibernate transport deadline while reading %s as retryable',
    async (phase) => {
      vi.stubGlobal(
        'fetch',
        vi.fn((_url, init) => {
          if (phase === 'body') {
            return Promise.resolve(
              new Response(new ReadableStream({ start() {} }), {
                headers: { 'content-type': 'application/json' },
              })
            );
          }
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
          });
        })
      );
      mocks.nodeAgentRequest.mockImplementation(realNodeAgent.nodeAgentRequest);
      mocks.hibernateAgentSessionOnNode.mockImplementation(
        realSnapshots.hibernateAgentSessionOnNode
      );
      const pending = expectRefusal(
        'The workspace took too long to acknowledge sleep. It may still be saving; wait a moment and try again.'
      );
      await vi.advanceTimersByTimeAsync(5100);
      await pending;
      expect(fetch).toHaveBeenCalledOnce();
    }
  );

  it('sleeps an Instant workspace normally (200 control)', async () => {
    sqlite.prepare("UPDATE nodes SET runtime = 'cf-container'").run();
    sqlite
      .prepare(
        `INSERT INTO compute_usage
      (id, user_id, workspace_id, node_id, server_type, vcpu_count, started_at)
      VALUES ('instant-usage', 'user-1', 'workspace-1', 'node-1', 'instant', 1, ?)`
      )
      .run(START.toISOString());
    const response = await post();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'sleeping' });
    expect(mocks.sleepVmAgentContainer).toHaveBeenCalledOnce();
    // Instant usage closes inside the exact-claim finalization batch, not the VM helper.
    expect(
      sqlite.prepare("SELECT ended_at FROM compute_usage WHERE id = 'instant-usage'").get()
    ).toEqual({ ended_at: expect.any(String) });
    expect(sqlite.prepare("SELECT status FROM nodes WHERE id = 'node-1'").get()).toEqual({
      status: 'sleeping',
    });
    expect(mocks.stopComputeTracking).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('retains a non-timeout Instant transport fault as a server error', async () => {
    sqlite.prepare("UPDATE nodes SET runtime = 'cf-container'").run();
    env.VM_AGENT_CONTAINER = {} as Env['VM_AGENT_CONTAINER'];
    mocks.fetchVmAgentContainer.mockRejectedValue(new Error('unexpected container fault'));
    mocks.nodeAgentRequest.mockImplementation(realNodeAgent.nodeAgentRequest);
    mocks.hibernateAgentSessionOnNode.mockImplementation(realSnapshots.hibernateAgentSessionOnNode);
    expect((await post()).status).toBe(500);
    expect(errorLog).toHaveBeenCalledOnce();
    expect(mocks.markVmAgentContainerRequestInterrupted).not.toHaveBeenCalled();
  });

  it.each(['marked', 'mark-failed'] as const)(
    'reports a real Instant hibernate deadline when recovery is %s',
    async (recovery) => {
      sqlite.prepare("UPDATE nodes SET runtime = 'cf-container'").run();
      env.VM_AGENT_CONTAINER = {} as Env['VM_AGENT_CONTAINER'];
      mocks.fetchVmAgentContainer.mockImplementation(() => new Promise(() => {}));
      if (recovery === 'marked') {
        mocks.markVmAgentContainerRequestInterrupted.mockResolvedValue({
          code: 'RUNTIME_REQUEST_INTERRUPTED',
          message: 'Runtime interrupted',
        });
      } else {
        mocks.markVmAgentContainerRequestInterrupted.mockRejectedValue(
          new Error('mark unavailable')
        );
      }
      mocks.nodeAgentRequest.mockImplementation(realNodeAgent.nodeAgentRequest);
      mocks.hibernateAgentSessionOnNode.mockImplementation(
        realSnapshots.hibernateAgentSessionOnNode
      );
      const pending = expectRefusal(
        'The workspace took too long to acknowledge sleep. It may still be saving; wait a moment and try again.'
      );
      await vi.advanceTimersByTimeAsync(5100);
      await pending;
      expect(mocks.fetchVmAgentContainer).toHaveBeenCalledOnce();
      expect(mocks.markVmAgentContainerRequestInterrupted).toHaveBeenCalledOnce();
    }
  );

  it('reports a completed but incomplete capture as retryable', async () => {
    const capture = mocks.hibernateAgentSessionOnNode.getMockImplementation()!;
    mocks.hibernateAgentSessionOnNode.mockImplementation(async (...args) => {
      const result = await capture(...args);
      sqlite
        .prepare("UPDATE session_snapshots SET status = 'degraded', degradation = 'home-skipped'")
        .run();
      return result;
    });
    await expectRefusal(
      'Sleep could not save a complete snapshot. The required sleep will retry automatically; try again shortly.'
    );
  });

  it.each([
    'entry exceeds size threshold',
    'staged entry exceeds size threshold',
    'snapshot budget exhausted',
    'snapshot WIP artifact exceeds remaining budget: 300000000 > 268435456',
  ])('reports a size refusal from the real captured manifest (%s)', async (reason) => {
    const capture = mocks.hibernateAgentSessionOnNode.getMockImplementation()!;
    mocks.hibernateAgentSessionOnNode.mockImplementation(async (...args) => {
      const result = await capture(...args);
      const row = sqlite.prepare('SELECT manifest_json FROM session_snapshots').get() as {
        manifest_json: string;
      };
      sqlite
        .prepare(
          "UPDATE session_snapshots SET status = 'degraded', degradation = 'wip-skipped', manifest_json = ?"
        )
        .run(
          JSON.stringify({
            ...JSON.parse(row.manifest_json),
            skipped: [{ path: 'private-file.bin', reason, sizeBytes: 420 * 1024 * 1024 }],
          })
        );
      return result;
    });
    await expectRefusal(
      'Sleep could not save all files because the snapshot size limit was exceeded. Reduce large files and try again.',
      422,
      'SNAPSHOT_SIZE_LIMIT'
    );
  });

  it.each(['slow', 'stalled'] as const)(
    'keeps the interactive VM stop budget for explicit Sleep (%s stop)',
    async (behavior) => {
      let stopEntered!: () => void;
      const stopping = new Promise<void>((resolve) => {
        stopEntered = resolve;
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(
          (_url, init: RequestInit) =>
            new Promise<Response>((resolve, reject) => {
              stopEntered();
              // A real VM stop can take longer than the background probe budget.
              const timer =
                behavior === 'slow'
                  ? setTimeout(() => resolve(Response.json({ success: true })), 6000)
                  : undefined;
              init.signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  reject(init.signal?.reason);
                },
                { once: true }
              );
            })
        )
      );
      mocks.stopWorkspaceOnNode.mockImplementation(realNodeAgent.stopWorkspaceOnNode);
      const response = post();
      await stopping;
      expect(fixture.sessionStatus).toBe('active');
      await vi.advanceTimersByTimeAsync(behavior === 'slow' ? 6001 : 30_001);
      if (behavior === 'slow') {
        expect((await response).status).toBe(200);
        expect(fixture.sessionStatus).toBe('sleeping');
        expect(sqlite.prepare('SELECT status FROM workspaces').get()).toEqual({
          status: 'sleeping',
        });
        expect(sqlite.prepare('SELECT sleep_status FROM session_snapshots').get()).toEqual({
          sleep_status: 'sleeping',
        });
        expect(mocks.stopComputeTracking).toHaveBeenCalledOnce();
        expect(errorLog).not.toHaveBeenCalled();
      } else {
        expect((await response).status).toBe(500);
        expect(fixture.sessionStatus).toBe('active');
        expect(
          sqlite.prepare('SELECT sleep_status, sleep_error FROM session_snapshots').get()
        ).toEqual({
          sleep_status: 'stopping',
          sleep_error: expect.stringContaining('Request timed out after 30000ms:'),
        });
        expect(mocks.stopComputeTracking).not.toHaveBeenCalled();
        expect(errorLog).toHaveBeenCalledOnce();
      }
      expect(fetch).toHaveBeenCalledOnce();
      expect(mocks.stopWorkspaceOnNode).toHaveBeenCalledOnce();
    }
  );

  it.each([
    ['RUNTIME_RECOVERING', 503],
    ['RUNTIME_STOPPED', 410],
  ] as const)(
    'preserves the designed %s response from the real node-agent boundary across sleep RPC',
    async (code, status) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ error: code }, { status }))
      );
      mocks.nodeAgentRequest.mockImplementation(realNodeAgent.nodeAgentRequest);
      mocks.hibernateAgentSessionOnNode.mockImplementation(
        realSnapshots.hibernateAgentSessionOnNode
      );
      const response = await post();
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: code, message: expect.any(String) });
      expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
      expect(fixture.sessionStatus).toBe('active');
    }
  );

  it('retains malformed hibernate JSON as a genuine server fault', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('invalid-json', {
            headers: { 'content-type': 'application/json' },
          })
      )
    );
    mocks.nodeAgentRequest.mockImplementation(realNodeAgent.nodeAgentRequest);
    mocks.hibernateAgentSessionOnNode.mockImplementation(realSnapshots.hibernateAgentSessionOnNode);
    const response = await post();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      error: 'INTERNAL_ERROR',
      message: 'Internal server error',
    });
    expect(errorLog).toHaveBeenCalledOnce();
  });

  it('retains the unrelated server-fault control', async () => {
    mocks.hibernateAgentSessionOnNode.mockRejectedValue(new Error('unexpected capture fault'));
    const response = await post();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      error: 'INTERNAL_ERROR',
      message: 'Internal server error',
    });
    expect(errorLog).toHaveBeenCalledOnce();
  });

  it('does not turn these failures into scheduler safe deferrals', () => {
    for (const kind of [
      'claim_unavailable',
      'no_agent_session',
      'snapshot_pending',
      'snapshot_incomplete',
      'snapshot_size_limit',
      'hibernate_timeout',
    ] as const) {
      expect(isSafeSleepDeferral(new SessionSleepError(kind, 'expected outcome'))).toBe(false);
    }
  });
});
