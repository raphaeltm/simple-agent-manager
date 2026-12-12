import type Database from 'better-sqlite3';
import { expect } from 'vitest';

import * as schema from '../../../src/db/schema';
import { createAllSchemaTables } from '../../helpers/sqlite-d1';
import { seedCloudCredential, seedProjectWithMember, seedUser } from './capacity-pool-test-seeds';

export function seedDispatchLayers(sqlite: Database.Database) {
  createAllSchemaTables(sqlite, schema);
  seedUser(sqlite, 'user-1');
  seedProjectWithMember(sqlite, { projectId: 'project-1', userId: 'user-1', role: 'owner' });
  seedCloudCredential(sqlite, {
    id: 'project-cloud-1',
    userId: 'user-1',
    projectId: 'project-1',
  });
  sqlite
    .prepare(`UPDATE projects SET resource_requirements_json = ? WHERE id = 'project-1'`)
    .run(JSON.stringify({ minDiskGb: 0, exclusiveNode: false }));
  sqlite
    .prepare(
      `INSERT INTO agent_profiles (
         id, project_id, user_id, name, agent_type, effort, resource_requirements_json
       )
       VALUES ('profile-1', 'project-1', 'user-1', 'Profile One', 'claude-code', 'auto', ?)`
    )
    .run(JSON.stringify({ minMemoryGb: 12 }));
  sqlite
    .prepare(
      `INSERT INTO skills (
         id, project_id, user_id, name, agent_type, resource_requirements_json
       )
       VALUES ('skill-1', 'project-1', 'user-1', 'Skill One', 'claude-code', ?)`
    )
    .run(JSON.stringify({ minVcpu: 4 }));
}

export function expectDispatchLayers(sqlite: Database.Database, parentTaskId?: string) {
  const taskRow = sqlite
    .prepare(
      `SELECT resource_requirements_json, resource_requirement_plan_json,
        resource_requirements_source, resolved_reservation_json
       FROM tasks WHERE parent_task_id IS ?`
    )
    .get(parentTaskId ?? null) as {
    resource_requirements_json: string | null;
    resource_requirement_plan_json: string;
    resource_requirements_source: string | null;
    resolved_reservation_json: string;
  };
  expect(JSON.parse(taskRow.resource_requirements_json ?? '{}')).toEqual({ minVcpu: 4 });
  expect(taskRow.resource_requirements_source).toBe('skill');
  const plan = JSON.parse(taskRow.resource_requirement_plan_json) as {
    intent: Record<string, unknown>;
  };
  expect(plan.intent).toMatchObject({
    skill: { minVcpu: 4 },
    agentProfile: { minMemoryGb: 12 },
    project: { minDiskGb: 0, exclusiveNode: false },
  });
  const reservation = JSON.parse(taskRow.resolved_reservation_json) as {
    cpuMillis: number;
    memoryMb: number;
    diskMb: number;
    exclusiveNode: boolean;
    fieldProvenance: Record<string, { source: string; value: unknown }>;
  };
  expect(reservation).toMatchObject({
    cpuMillis: 4000,
    memoryMb: 12 * 1024,
    diskMb: 0,
    exclusiveNode: false,
  });
  expect(reservation.fieldProvenance.minMemoryGb).toMatchObject({
    source: 'agent-profile',
    value: 12,
  });
}
