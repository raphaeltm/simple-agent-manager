import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import { handleNodeProvisioning } from '../../src/durable-objects/task-runner/node-steps';
import type { TaskRunnerContext } from '../../src/durable-objects/task-runner/types';
import { resumeWorkspacePlacementFallback } from '../../src/durable-objects/task-runner/workspace-placement-fallback';
import * as nodesService from '../../src/services/nodes';
import { capacityPoolMaxNodesMigrationSql } from '../helpers/capacity-pool-migrations';
import { capacityPoolRunnerState } from '../helpers/capacity-pool-runner-state';
import { createAllSchemaTables, createSqliteD1 } from '../helpers/sqlite-d1';

describe('capacity pool node-limit handler boundary', () => {
  let sqlite: Database.Database;

  afterEach(() => sqlite.close());

  it.each([false, true])(
    'translates the real trigger abort, including after fallback (%s)',
    async (afterFallback) => {
      sqlite = new Database(':memory:');
      createAllSchemaTables(sqlite, schema);
      sqlite.exec(`
      INSERT INTO users (id) VALUES ('user-1');
      INSERT INTO tasks (id, project_id, user_id, status) VALUES ('task-1', 'project-1', 'user-1', 'queued');
      INSERT INTO capacity_pools
        (id, scope, owner_user_id, name, is_default, status, strategy, exhaustion_policy, max_nodes)
      VALUES ('pool-1', 'user', 'user-1', 'Pool', 1, 'active', 'spread', 'queue', 1);
      INSERT INTO nodes
        (id, user_id, name, status, capacity_pool_id, node_role, node_class)
      VALUES ('existing-node', 'user-1', 'Existing', 'running', 'pool-1', 'workspace', 'managed');
    `);
      const triggerOffset = capacityPoolMaxNodesMigrationSql.indexOf('CREATE TRIGGER');
      if (triggerOffset < 0) throw new Error('capacity pool trigger missing from migration');
      sqlite.exec(capacityPoolMaxNodesMigrationSql.slice(triggerOffset));

      const state = capacityPoolRunnerState({ exhaustionPolicy: 'fail', maxNodes: 2 });
      const database = createSqliteD1(sqlite);
      const rc = {
        env: {
          DATABASE: database,
          MAX_NODES_PER_USER: '10',
          COMPUTE_QUOTA_ENFORCEMENT_ENABLED: 'false',
        },
        ctx: {
          storage: { put: vi.fn(async () => undefined), setAlarm: vi.fn(async () => undefined) },
        },
        assertRecoveryAuthority: vi.fn(async () => undefined),
        advanceToStep: vi.fn(async () => undefined),
        getProvisionPollIntervalMs: () => 1000,
        getProvisionTimeoutMs: () => 600_000,
        updateD1ExecutionStep: vi.fn(async () => undefined),
      } as unknown as TaskRunnerContext;
      const provisionSpy = vi.spyOn(nodesService, 'provisionNode');

      if (afterFallback) {
        sqlite.exec(
          "UPDATE nodes SET runtime = 'vm' WHERE id = 'existing-node'; UPDATE tasks SET auto_provisioned_node_id = 'existing-node' WHERE id = 'task-1'"
        );
        state.stepResults.nodeId = 'existing-node';
        state.stepResults.autoProvisioned = true;
        state.rejectedAutoProvisionedNodeId = 'existing-node';
        expect(await resumeWorkspacePlacementFallback(state, rc)).toBe(true);
        expect(state.stepResults.nodeId).toBeNull();
        expect(
          sqlite.prepare("SELECT task_provisioned FROM nodes WHERE id = 'existing-node'").get()
        ).toEqual({ task_provisioned: 1 });
      }

      await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
        message: 'Capacity pool node limit (2) reached and no node can fit the request.',
        permanent: true,
      });

      expect(provisionSpy).not.toHaveBeenCalled();
      expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM nodes`).get()).toEqual({ count: 1 });
    }
  );
});
