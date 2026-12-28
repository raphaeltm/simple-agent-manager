/** Real alarm -> placement -> D1 admission CAS -> real held TaskRunner start. */
import { readPersistedTaskResourcePlan } from '@simple-agent-manager/scheduler-core';
import { resolveResourceReservation } from '@simple-agent-manager/shared';
import { env, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/d1';
import { describe, expect, it } from 'vitest';

import * as schema from '../../src/db/schema';
import type { ProjectOrchestrator } from '../../src/durable-objects/project-orchestrator';
import type { StartTaskInput, TaskRunner } from '../../src/durable-objects/task-runner';
import type { Env } from '../../src/env';
import { startOrchestration } from '../../src/services/project-orchestrator';
import { ensurePoolsWithStarterMachines } from '../helpers/capacity-pool-picks';
import { seedInstallation, seedMission, seedProject, seedTask, seedUser } from './helpers/seed-d1';

describe('mission scheduler initial planning status', () => {
  it.each([
    ['planning', null, null, null, null],
    ['active', null, null, null, null],
    ['paused', null, null, null, null],
    ['active', 'macos', null, null, null],
    ['active', 'macos', null, null, 'linux'],
    ['active', 'linux', 'macos', null, null],
    ['active', 'macos', 'linux', null, null],
    ['active', 'macos', 'macos', 'linux', null],
    ['active', 'linux', 'macos', null, 'any'],
  ] as const)(
    'honors the %s mission fence, project OS %s, profile OS %s, skill OS %s and task OS %s',
    async (status, projectOs, profileOs, skillOs, taskOs) => {
      const key = `auto-${status}-${projectOs}-${profileOs}-${skillOs}-${taskOs}`;
      const expectedOs = taskOs ?? skillOs ?? profileOs ?? projectOs;
      const project = `${key}-project`,
        owner = `${key}-owner`,
        mission = `${key}-mission`,
        task = `${key}-task`;
      await seedUser(owner);
      await seedInstallation(`${key}-install`, owner);
      await seedProject(project, owner, `${key}-install`);
      await env.DATABASE.prepare(
        "UPDATE projects SET default_provider='hetzner',default_location='nbg1',default_vm_size='small',default_agent_type='opencode',resource_requirements_json=? WHERE id=?"
      )
        .bind(projectOs ? JSON.stringify({ requiredOs: projectOs }) : null, project)
        .run();
      const now = new Date().toISOString();
      const profile = profileOs ? `${key}-profile` : null;
      const skill = skillOs ? `${key}-skill` : null;
      if (profile) {
        await env.DATABASE.prepare(
          `INSERT INTO agent_profiles(id,project_id,user_id,name,agent_type,runtime,resource_requirements_json,created_at,updated_at)
           VALUES(?,?,?,'Mission profile','opencode','vm',?,?,?)`
        )
          .bind(profile, project, owner, JSON.stringify({ requiredOs: profileOs }), now, now)
          .run();
      }
      if (skill) {
        await env.DATABASE.prepare(
          `INSERT INTO skills(id,project_id,user_id,name,resource_requirements_json,created_at,updated_at)
           VALUES(?,?,?,'Mission skill',?,?,?)`
        )
          .bind(skill, project, owner, JSON.stringify({ requiredOs: skillOs }), now, now)
          .run();
      }
      await env.DATABASE.prepare(
        `INSERT INTO credentials
      (id,user_id,project_id,provider,credential_type,credential_kind,is_active,encrypted_token,iv,created_at,updated_at)
      VALUES(?,?,?,'hetzner','cloud-provider','api-key',1,'fixture-token','fixture-iv',?,?)`
      )
        .bind(`${key}-credential`, owner, project, now, now)
        .run();
      await ensurePoolsWithStarterMachines(drizzle(env.DATABASE, { schema }) as never, {
        userId: owner,
        projectId: project,
        includeInstallation: false,
        owner: { userId: owner, projectId: project },
      });
      await seedMission(mission, project, owner, { status });
      await seedTask(task, project, owner, { status: 'queued' });
      await env.DATABASE.prepare(
        "UPDATE tasks SET mission_id=?,scheduler_state='schedulable',agent_profile_hint=?,skill_id=?,resource_requirements_json=?,resource_requirements_source=? WHERE id=?"
      )
        .bind(
          mission,
          profile,
          skill,
          taskOs ? JSON.stringify({ requiredOs: taskOs }) : null,
          taskOs ? 'task' : null,
          task
        )
        .run();
      await startOrchestration(env, project, mission);
      const stub = env.PROJECT_ORCHESTRATOR.get(
        env.PROJECT_ORCHESTRATOR.idFromName(project)
      ) as DurableObjectStub<ProjectOrchestrator>;
      const runner = env.TASK_RUNNER.get(
        env.TASK_RUNNER.idFromName(task)
      ) as DurableObjectStub<TaskRunner>;
      let starts = 0;
      await runInDurableObject(stub, async (instance, state) => {
        const target = instance as unknown as { env: Env };
        const original = target.env;
        target.env = {
          ...original,
          TASK_RUNNER: {
            idFromName: original.TASK_RUNNER.idFromName.bind(original.TASK_RUNNER),
            get(id: DurableObjectId) {
              return {
                start: async (input: StartTaskInput) => {
                  starts++;
                  await runInDurableObject(
                    original.TASK_RUNNER.get(id) as DurableObjectStub<TaskRunner>,
                    async (actual, runnerState) => {
                      await actual.start(input);
                      await runnerState.storage.deleteAlarm();
                    }
                  );
                },
              };
            },
          } as unknown as Env['TASK_RUNNER'],
        };
        try {
          await instance.alarm();
        } finally {
          target.env = original;
          await state.storage.deleteAlarm();
        }
      });
      const row = await env.DATABASE.prepare(
        `SELECT status,chat_session_id,resource_requirement_plan_json AS planJson,
                json_extract(resolved_reservation_json,'$.requiredOs') AS requiredOs,
                json_extract(resolved_reservation_json,'$.fieldProvenance.requiredOs.sourceId') AS sourceId
         FROM tasks WHERE id=?`
      )
        .bind(task)
        .first<{
          status: string;
          planJson: string | null;
          chat_session_id: string | null;
          requiredOs: string | null;
          sourceId: string | null;
        }>();
      expect(row?.status).toBe(expectedOs === 'macos' ? 'failed' : 'queued');
      if (status === 'paused' || expectedOs === 'macos') {
        expect(starts).toBe(0);
        expect(row?.chat_session_id).toBeNull();
        expect(await runner.getStatus()).toBeNull();
        if (expectedOs === 'macos') {
          const decision = await runInDurableObject(stub, async (_, state) =>
            state.storage.sql
              .exec("SELECT reason FROM decision_log WHERE action='skip' AND task_id=?", task)
              .toArray()
          );
          expect(decision).toContainEqual({ reason: expect.stringContaining('requires macOS') });
        }
      } else {
        expect(starts).toBe(1);
        expect(row?.requiredOs).toBe(expectedOs);
        const plan = readPersistedTaskResourcePlan({
          taskId: task,
          projectId: project,
          userId: owner,
          resourceRequirementPlanJson: row?.planJson,
        });
        expect(plan.source).toBe(expectedOs ? 'plan-v2' : 'plan-v1');
        expect(plan.resolvedReservation?.requiredOs ?? null).toBe(expectedOs);
        // Run with resourceRequirements: null clears only the task override.
        delete plan.layers.task;
        expect(resolveResourceReservation(plan.layers).requiredOs ?? null).toBe(
          skillOs ?? profileOs ?? projectOs
        );
        if (expectedOs) expect(row?.sourceId).toBe(taskOs ? task : (skill ?? profile ?? project));
        expect(row?.chat_session_id).toEqual(expect.any(String));
        expect(await runner.getStatus()).toMatchObject({
          currentStep: 'node_selection',
          stepResults: { chatSessionId: row?.chat_session_id },
        });
      }
      expect(
        await env.DATABASE.prepare('SELECT status FROM missions WHERE id=?').bind(mission).first()
      ).toEqual({ status });
    }
  );
});
