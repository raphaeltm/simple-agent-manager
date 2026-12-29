/**
 * Registered machines as pool members, against a real SQLite engine: the guard is a SQL predicate,
 * so a mocked `.where()` would pass with it deleted (rule 28). Every refusal has the owner control.
 */
import { resolveWorkspaceAdmissionPolicy } from '@simple-agent-manager/scheduler-core';
import {
  type CapacityPlacementSnapshot,
  resolveResourceReservation,
} from '@simple-agent-manager/shared';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../../../src/db/schema';
import { findMachineWithFiles } from '../../../src/durable-objects/task-runner/machine-selection';
import { findNodeWithCapacity } from '../../../src/durable-objects/task-runner/node-selection';
import {
  countPoolMachines,
  hasMachineInEffectivePool,
} from '../../../src/services/capacity-pool-machines';
import {
  reserveWorkspacePlacement,
  type WorkspacePlacementInput,
} from '../../../src/services/workspace-placement';
import { capacityPoolRunnerState } from '../../helpers/capacity-pool-runner-state';
import { createIncompatibleCapacityFixture } from '../../helpers/incompatible-agent-capacity-fixture';
import { createAllSchemaTables, createSqliteD1WithBindLimit } from '../../helpers/sqlite-d1';

const POLICY = resolveWorkspaceAdmissionPolicy({} as never);
const NOW = new Date().toISOString();
const USER = 'user-1';
const PROJECT = 'project-1';
type Scope = 'user' | 'project' | 'installation';

let sqlite: Database.Database;
let database: D1Database;

function insert(table: string, row: Record<string, unknown>) {
  const keys = Object.keys(row);
  sqlite
    .prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
    .run(...(Object.values(row) as never[]));
}

function seedPool(scope: Scope, overrides: Record<string, unknown> = {}): string {
  const id = `pool-${scope}`;
  insert('capacity_pools', {
    id,
    scope,
    owner_user_id: scope === 'user' ? USER : null,
    owner_project_id: scope === 'project' ? PROJECT : null,
    name: 'pool',
    is_default: 1,
    revision: 4,
    status: 'active',
    configuration_state: 'configured-empty',
    strategy: 'balanced',
    exhaustion_policy: 'queue',
    migration_state: 'complete',
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  });
  return id;
}

function seedMachine(scope: Scope, overrides: Record<string, unknown> = {}) {
  insert('nodes', {
    id: 'machine-1',
    user_id: USER,
    name: 'machine',
    status: 'running',
    runtime: 'vm',
    vm_size: 'medium',
    vm_location: 'own-machine',
    node_role: 'workspace',
    node_class: 'user-owned',
    credential_source: 'self-hosted',
    workload_role: 'workspace',
    capacity_pool_id: `pool-${scope}`,
    capacity_pool_scope: scope,
    capacity_pool_revision: 1,
    capacity_pool_project_id: scope === 'project' ? PROJECT : null,
    observed_provider_instance_vcpu_count: 4,
    observed_provider_instance_memory_mb: 16 * 1024,
    observed_provider_instance_disk_gb: 100,
    observed_hardware_source: 'observed',
    health_status: 'healthy',
    agent_ready_at: NOW,
    heartbeat_stale_after_seconds: 180,
    node_mode: 'shared',
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  });
}

function snapshot(scope: Scope, overrides: Partial<CapacityPlacementSnapshot> = {}) {
  return {
    capacityPoolId: `pool-${scope}`,
    capacityPoolScope: scope,
    capacityPoolRevision: 4,
    capacitySourceId: null,
    capacitySourceGeneration: null,
    capacitySourceExternalRef: null,
    capacityPoolCandidateId: null,
    placementCredentialSource: null,
    placementCredentialReference: null,
    placementCredentialVersion: null,
    capacityPoolProjectId: scope === 'project' ? PROJECT : null,
    workloadRole: 'workspace',
    providerInstanceType: null,
    providerInstanceVcpuCount: null,
    providerInstanceMemoryMb: null,
    providerInstanceDiskGb: null,
    placementExplanationJson: null,
    nodeClass: 'user-owned',
    ...overrides,
  } as CapacityPlacementSnapshot;
}

function place(scope: Scope, overrides: Partial<WorkspacePlacementInput> = {}) {
  return reserveWorkspacePlacement(
    database,
    {
      id: `ws-${Math.random().toString(36).slice(2)}`,
      nodeId: 'machine-1',
      projectId: PROJECT,
      userId: USER,
      installationId: 'installation-1',
      name: 'workspace',
      displayName: 'workspace',
      normalizedDisplayName: 'workspace',
      repository: 'acme/repo',
      branch: 'main',
      vmSize: 'medium',
      vmLocation: 'own-machine',
      workspaceProfile: 'full',
      devcontainerConfigName: null,
      agentProfileHint: null,
      resourceRequirementsJson: null,
      capacityPlacementSnapshot: snapshot(scope),
      createdAt: NOW,
      ...overrides,
    },
    POLICY
  );
}

const member = (project: string, user: string) =>
  insert('project_members', {
    project_id: project,
    user_id: user,
    role: 'owner',
    status: 'active',
    created_at: NOW,
    updated_at: NOW,
  });

beforeEach(() => {
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  // D1 refuses a statement with more than 100 bound parameters; SQLite does not.
  database = createSqliteD1WithBindLimit(sqlite, 100);
  member(PROJECT, USER);
  member('project-2', USER);
  member(PROJECT, 'user-2');
});
afterEach(() => sqlite.close());

describe('placing a workspace on a registered machine', () => {
  it.each([
    ['darwin', 'macos', true],
    ['darwin', 'linux', false],
    ['linux', 'macos', false],
    ['linux', 'linux', true],
    ['other', 'macos', false],
    ['corrupt', 'linux', false],
    ['corrupt', 'any', true],
    [null, 'macos', false],
  ] as const)(
    'checks enrollment OS %s against %s at the final write',
    async (os, requiredOs, matches) => {
      seedPool('user');
      seedMachine('user');
      if (os) {
        insert('machine_enrollments', {
          id: 'enrollment',
          user_id: USER,
          name: 'machine',
          pool_scope: 'user',
          code_hash: 'used',
          expires_at: NOW,
          node_id: 'machine-1',
          facts_json: os === 'corrupt' ? '{' : JSON.stringify({ os }),
          created_at: NOW,
          updated_at: NOW,
        });
      }
      const resolvedReservation = { ...resolveResourceReservation({}), requiredOs };
      expect(await place('user', { resolvedReservation })).toBe(matches);
      expect(
        await countPoolMachines(drizzle(database, { schema }), 'pool-user', USER, requiredOs)
      ).toBe(matches ? 1 : 0);
    }
  );

  it.each(['user', 'project', 'installation'] as const)(
    'admits a machine in the effective %s pool',
    async (scope) => {
      seedPool(scope);
      seedMachine(scope);
      expect(await place(scope)).toBe(true);
    }
  );

  it("refuses another project's run on a project machine", async () => {
    seedPool('project');
    seedMachine('project');
    expect(await place('project', { projectId: 'project-2' })).toBe(false);
    expect(await place('project')).toBe(true);
  });

  it("refuses another user's run", async () => {
    seedPool('project');
    seedMachine('project');
    expect(await place('project', { userId: 'user-2' })).toBe(false);
    expect(await place('project')).toBe(true);
  });

  it('refuses a machine whose pool is outranked by a project pool', async () => {
    seedPool('user');
    seedMachine('user');
    expect(await place('user')).toBe(true);
    seedPool('project');
    expect(await place('user')).toBe(false);
  });

  it.each([
    ['is no longer the default', { is_default: 0 }],
    ['is not active', { status: 'disabled' }],
  ])('refuses a machine whose pool %s', async (_name, overrides) => {
    seedPool('user', overrides);
    seedMachine('user');
    expect(await place('user')).toBe(false);
  });

  it('refuses a machine whose size was never observed', async () => {
    seedPool('user');
    seedMachine('user');
    sqlite.exec(`UPDATE nodes SET observed_hardware_source = NULL`);
    expect(await place('user')).toBe(false);
    sqlite.exec(`UPDATE nodes SET observed_hardware_source = 'observed'`);
    expect(await place('user')).toBe(true);
  });

  it('refuses a plan that names no pool', async () => {
    seedPool('user');
    seedMachine('user');
    expect(
      await place('user', { capacityPlacementSnapshot: null, authorityNodeClass: 'user-owned' })
    ).toBe(false);
    expect(
      await place('user', {
        capacityPlacementSnapshot: snapshot('user', {
          capacityPoolId: null,
          capacityPoolScope: null,
        }),
      })
    ).toBe(false);
  });

  it("is not outranked by a project pool that only holds someone else's machine", async () => {
    seedPool('user');
    seedMachine('user');
    seedPool('project');
    seedMachine('project', { id: 'machine-2', user_id: 'user-2' });
    expect(await place('user')).toBe(true);
    // Their own machine in it, or a cloud account of the project, makes that pool theirs to use.
    seedMachine('project', { id: 'machine-3' });
    expect(await place('user')).toBe(false);
  });

  it('is outranked by a project pool that has had a cloud account', async () => {
    seedPool('user');
    seedMachine('user');
    seedPool('project');
    seedMachine('project', { id: 'machine-2', user_id: 'user-2' });
    insert('capacity_sources', {
      id: 'source-1',
      scope: 'project',
      owner_project_id: PROJECT,
      provider: 'hetzner',
      source_kind: 'cloud-provider-credential',
      status: 'disabled',
      created_at: NOW,
      updated_at: NOW,
    });
    expect(await place('user')).toBe(false);
  });

  it('refuses when the plan names a pool the machine is not in', async () => {
    seedPool('user');
    seedPool('installation');
    seedMachine('installation');
    expect(await place('user')).toBe(false);
  });

  it('refuses a cloud VM claimed as a registered machine', async () => {
    seedPool('user');
    seedMachine('user', { node_class: 'managed' });
    expect(await place('user')).toBe(false);
  });

  it('refuses a machine that is not online yet', async () => {
    seedPool('user');
    seedMachine('user', { status: 'creating' });
    expect(await place('user')).toBe(false);
  });
});

describe('waking a chat that slept on a machine', () => {
  const find = async (nodeId: string | null) => {
    const state = capacityPoolRunnerState({ exhaustionPolicy: 'fail', maxNodes: 1 });
    state.config.capacityPoolSelection = {
      ...state.config.capacityPoolSelection!,
      poolId: 'pool-user',
      revision: 4,
      candidates: [],
      poolSnapshot: snapshot('user'),
    };
    state.config.sleptIn = nodeId ? { workspaceId: 'ws-slept', nodeId } : null;
    const context = { env: { DATABASE: database } } as unknown as Parameters<
      typeof findNodeWithCapacity
    >[1];
    return (await findNodeWithCapacity(state, context))?.nodeId;
  };
  const metrics = JSON.stringify({ cpuLoadAvg1: 0, memoryPercent: 5, diskPercent: 5 });
  const seen = { last_heartbeat_at: NOW, last_metrics: metrics };

  it('goes to the machine that has its files, unless that one cannot take it', async () => {
    seedPool('user');
    for (const id of ['machine-1', 'machine-2', 'machine-3']) seedMachine('user', { id, ...seen });
    const usual = await find(null);
    expect(usual).toBeTruthy();
    for (const id of ['machine-1', 'machine-2', 'machine-3']) expect(await find(id)).toBe(id);
    const other = usual === 'machine-1' ? 'machine-2' : 'machine-1';
    sqlite.exec(`UPDATE nodes SET health_status = 'unhealthy' WHERE id = '${other}'`);
    expect(await find(other)).toBe(usual);
    expect(await find('a-machine-that-is-gone')).toBe(usual);
  });

  it('does not look for the files on a server SAM rents, which has deleted them', async () => {
    const { sqlite: rented, state, rc } = createIncompatibleCapacityFixture();
    const columns = (rented.pragma('table_info(nodes)') as { name: string }[])
      .map(({ name }) => name)
      .filter((name) => name !== 'id');
    rented.exec(`UPDATE capacity_pools SET max_nodes = 2;
      UPDATE nodes SET agent_version = 'current-agent', created_at = '${NOW}',
        last_metrics = '${metrics}';
      INSERT INTO nodes (id, ${columns}) SELECT 'slept-here', ${columns} FROM nodes`);
    state.config.sleptIn = { workspaceId: 'ws-slept', nodeId: 'slept-here' };
    // Both can take the chat, and the pool fills the busiest server first.
    expect((await findNodeWithCapacity(state, rc))?.nodeId).toBe('existing-node');
    rented.exec(`UPDATE nodes SET status = 'stopped' WHERE id = 'existing-node'`);
    expect((await findNodeWithCapacity(state, rc))?.nodeId).toBe('slept-here');
    expect(await findMachineWithFiles(state, rc)).toBeNull();
    rented.close();
  });
});

describe('finding the machines of a pool', () => {
  const db = () => drizzle(database, { schema });

  it('counts an offline machine but not a removed one, and only the owner’s', async () => {
    seedPool('user');
    seedMachine('user', { health_status: 'unhealthy' });
    seedMachine('user', { id: 'machine-2', status: 'deleted' });
    seedMachine('user', { id: 'machine-3', user_id: 'user-2' });
    expect(await countPoolMachines(db(), 'pool-user', USER)).toBe(1);
  });

  it('looks only at the pool that decides placement', async () => {
    seedPool('user');
    seedMachine('user');
    expect(await hasMachineInEffectivePool(db(), USER, PROJECT)).toBe(true);
    seedPool('project');
    expect(await hasMachineInEffectivePool(db(), USER, PROJECT)).toBe(false);
  });
});
