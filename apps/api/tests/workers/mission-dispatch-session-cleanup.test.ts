/** Real alarm -> ProjectData session -> D1 claim -> real held TaskRunner. */
import { env, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import type { ProjectOrchestrator } from '../../src/durable-objects/project-orchestrator';
import type { StartTaskInput, TaskRunner } from '../../src/durable-objects/task-runner';
import type { Env } from '../../src/env';
import * as projectData from '../../src/services/project-data';
import { startOrchestration } from '../../src/services/project-orchestrator';
import { ensurePoolsWithStarterMachines } from '../helpers/capacity-pool-picks';
import { seedInstallation, seedMission, seedProject, seedTask, seedUser } from './helpers/seed-d1';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

afterEach(() => vi.restoreAllMocks());

async function fixture(label: string) {
  const project = `cleanup-${label}-project`,
    owner = `cleanup-${label}-owner`,
    mission = `cleanup-${label}-mission`,
    task = `cleanup-${label}-task`;
  await seedUser(owner);
  await seedInstallation(`cleanup-${label}-install`, owner);
  await seedProject(project, owner, `cleanup-${label}-install`);
  await env.DATABASE.prepare(
    "UPDATE projects SET default_provider='hetzner',default_location='nbg1',default_vm_size='small',default_agent_type='opencode' WHERE id=?"
  )
    .bind(project)
    .run();
  const now = new Date().toISOString();
  await env.DATABASE.prepare(
    `INSERT INTO credentials
     (id,user_id,project_id,provider,credential_type,credential_kind,is_active,encrypted_token,iv,created_at,updated_at)
     VALUES(?,?,?,'hetzner','cloud-provider','api-key',1,'fixture-token','fixture-iv',?,?)`
  )
    .bind(`cleanup-${label}-credential`, owner, project, now, now)
    .run();
  await ensurePoolsWithStarterMachines(drizzle(env.DATABASE, { schema }) as never, {
    userId: owner,
    projectId: project,
    includeInstallation: false,
    owner: { userId: owner, projectId: project },
  });
  await seedMission(mission, project, owner, { status: 'active' });
  await seedTask(task, project, owner, { status: 'queued' });
  await env.DATABASE.prepare(
    "UPDATE tasks SET mission_id=?,scheduler_state='schedulable',description='Dispatch this task' WHERE id=?"
  )
    .bind(mission, task)
    .run();
  await startOrchestration(env, project, mission);
  const stub = env.PROJECT_ORCHESTRATOR.get(
    env.PROJECT_ORCHESTRATOR.idFromName(project)
  ) as DurableObjectStub<ProjectOrchestrator>;
  const runner = env.TASK_RUNNER.get(
    env.TASK_RUNNER.idFromName(task)
  ) as DurableObjectStub<TaskRunner>;
  return { project, mission, task, stub, runner };
}

async function taskRow(task: string) {
  return env.DATABASE.prepare('SELECT status,scheduler_state,chat_session_id FROM tasks WHERE id=?')
    .bind(task)
    .first();
}

/** Hold only the runner alarm: its real start still persists the dispatch input. */
async function withHeldRunner(
  f: Awaited<ReturnType<typeof fixture>>,
  work: (instance: ProjectOrchestrator, state: DurableObjectState) => Promise<void>
) {
  await runInDurableObject(f.stub, async (instance, state) => {
    const target = instance as unknown as { env: Env };
    const original = target.env;
    target.env = {
      ...original,
      TASK_RUNNER: {
        idFromName: original.TASK_RUNNER.idFromName.bind(original.TASK_RUNNER),
        get(id: DurableObjectId) {
          return {
            start: (input: StartTaskInput) =>
              runInDurableObject(
                original.TASK_RUNNER.get(id) as DurableObjectStub<TaskRunner>,
                async (actual, runnerState) => {
                  await actual.start(input);
                  await runnerState.storage.deleteAlarm();
                }
              ),
          };
        },
      } as unknown as Env['TASK_RUNNER'],
    };
    try {
      await work(instance, state);
    } finally {
      target.env = original;
      await state.storage.deleteAlarm();
    }
  });
}

describe('mission dispatch session ownership', () => {
  it('stops the session when cancellation wins inside createSession', async () => {
    const f = await fixture('create-cancel');
    const entered = deferred<string>();
    const release = deferred<void>();
    const create = projectData.createSession;
    vi.spyOn(projectData, 'createSession').mockImplementation(async (...args) => {
      const session = await create(...args);
      entered.resolve(session);
      await release.promise;
      return session;
    });
    let session!: string;
    await withHeldRunner(f, async (instance, state) => {
      const cycle = instance.alarm();
      session = await entered.promise;
      expect(await projectData.getSession(env, f.project, session)).toMatchObject({
        status: 'active',
      });
      expect(await taskRow(f.task)).toMatchObject({ status: 'queued', chat_session_id: null });
      const cancel = instance.cancelMission(f.project, f.mission);
      try {
        // Observe the real cancellation marker before releasing the deferred create.
        await vi.waitFor(() =>
          expect(
            state.storage.sql
              .exec('SELECT status FROM orchestrator_missions WHERE mission_id=?', f.mission)
              .one().status
          ).toBe('cancelling')
        );
      } finally {
        release.resolve();
        await cycle;
        expect(await cancel).toBe(true);
      }
    });
    expect(await taskRow(f.task)).toMatchObject({
      status: 'cancelled',
      scheduler_state: 'cancelled',
      chat_session_id: null,
    });
    expect(await f.runner.getStatus()).toBeNull();
    expect(await projectData.getSession(env, f.project, session)).toMatchObject({
      status: 'stopped',
    });
  });

  it.each([false, true])(
    'stops a session after persistMessage rejects (cancel=%s)',
    async (cancelled) => {
      const f = await fixture(`message-${cancelled}`);
      const entered = deferred<string>();
      const release = deferred<void>();
      vi.spyOn(projectData, 'persistMessage').mockImplementation(async (...args) => {
        entered.resolve(args[2]);
        await release.promise;
        throw new Error('injected initial message failure');
      });
      let session!: string;
      await withHeldRunner(f, async (instance, state) => {
        const cycle = instance.alarm();
        session = await entered.promise;
        expect(await projectData.getSession(env, f.project, session)).toMatchObject({
          status: 'active',
        });
        const cancel = cancelled ? instance.cancelMission(f.project, f.mission) : null;
        try {
          if (cancelled)
            await vi.waitFor(() =>
              expect(
                state.storage.sql
                  .exec('SELECT status FROM orchestrator_missions WHERE mission_id=?', f.mission)
                  .one().status
              ).toBe('cancelling')
            );
        } finally {
          release.resolve();
          await cycle;
          if (cancel) expect(await cancel).toBe(true);
        }
        expect(
          state.storage.sql
            .exec("SELECT reason FROM decision_log WHERE task_id=? AND action='skip'", f.task)
            .toArray()
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              reason: expect.stringContaining('injected initial message failure'),
            }),
          ])
        );
      });
      expect(await taskRow(f.task)).toMatchObject({
        status: cancelled ? 'cancelled' : 'queued',
        scheduler_state: cancelled ? 'cancelled' : 'schedulable',
        chat_session_id: null,
      });
      expect(await f.runner.getStatus()).toBeNull();
      expect(await projectData.getSession(env, f.project, session)).toMatchObject({
        status: 'stopped',
      });
    }
  );

  it('keeps the session active when an uncancelled cycle binds it and starts the runner', async () => {
    const f = await fixture('success');
    await withHeldRunner(f, async (instance) => {
      await instance.alarm();
    });
    const row = await taskRow(f.task);
    expect(row).toMatchObject({ status: 'queued', chat_session_id: expect.any(String) });
    const session = String(row!.chat_session_id);
    expect(await f.runner.getStatus()).toMatchObject({
      currentStep: 'node_selection',
      stepResults: { chatSessionId: session },
    });
    expect(await projectData.getSession(env, f.project, session)).toMatchObject({
      status: 'active',
    });
  });
});
