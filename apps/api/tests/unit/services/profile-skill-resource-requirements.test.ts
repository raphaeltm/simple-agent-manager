/**
 * Agent profile and skill writes of resource requirements, through the real services on a real
 * SQLite engine: absent keeps the stored value, null clears it, invalid input writes nothing.
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../../../src/db/schema';
import { createProfile, updateProfile } from '../../../src/services/agent-profiles';
import { createSkill, updateSkill } from '../../../src/services/skills';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const PROJECT = 'project-1';
const USER = 'user-1';
const ENV = {};

type Db = ReturnType<typeof drizzle<typeof schema>>;
type Body = {
  name?: string;
  resourceRequirements?: { minVcpu?: number; exclusiveNode?: boolean } | null;
  resourceRequirementsJson?: string | null;
};

const surfaces = [
  {
    surface: 'profile',
    table: 'agent_profiles',
    create: (db: Db, body: Body & { name: string }) => createProfile(db, PROJECT, USER, body, ENV),
    update: (db: Db, id: string, body: Body) => updateProfile(db, PROJECT, id, USER, body),
  },
  {
    surface: 'skill',
    table: 'skills',
    create: (db: Db, body: Body & { name: string }) => createSkill(db, PROJECT, USER, body, ENV),
    update: (db: Db, id: string, body: Body) => updateSkill(db, PROJECT, id, USER, body),
  },
];

describe.each(surfaces)('$surface resource requirements', ({ table, create, update }) => {
  let sqlite: Database.Database;
  let db: Db;

  function rows() {
    return sqlite
      .prepare(`SELECT name, resource_requirements_json AS json FROM ${table}`)
      .all() as Array<{ name: string; json: string | null }>;
  }

  function stored() {
    const json = rows()[0]?.json;
    return json == null ? null : JSON.parse(json);
  }

  beforeEach(() => {
    sqlite = new Database(':memory:');
    createAllSchemaTables(sqlite, schema);
    db = drizzle(createSqliteD1(sqlite), { schema });
  });

  afterEach(() => sqlite.close());

  it('creates with a value, with null and with the field left out', async () => {
    await create(db, { name: 'set', resourceRequirements: { minVcpu: 2, exclusiveNode: false } });
    await create(db, { name: 'json', resourceRequirementsJson: '{"minVcpu":4}' });
    await create(db, { name: 'cleared', resourceRequirements: null });
    await create(db, { name: 'absent' });

    const byName = Object.fromEntries(
      rows().map((row) => [row.name, row.json && JSON.parse(row.json)])
    );
    expect(byName).toEqual({
      set: { minVcpu: 2, exclusiveNode: false },
      json: { minVcpu: 4 },
      cleared: null,
      absent: null,
    });
  });

  it('keeps the stored value on an unrelated update and clears it on null', async () => {
    const { id } = await create(db, { name: 'original', resourceRequirements: { minVcpu: 2 } });

    await update(db, id, { name: 'renamed' });
    expect(rows()[0]?.name).toBe('renamed');
    expect(stored()).toEqual({ minVcpu: 2 });

    await update(db, id, { resourceRequirementsJson: '{"minVcpu":4}' });
    expect(stored()).toEqual({ minVcpu: 4 });

    await update(db, id, { resourceRequirements: null });
    expect(stored()).toBeNull();
  });

  it('prefers the object when both forms are sent', async () => {
    const { id } = await create(db, { name: 'both' });

    await update(db, id, {
      resourceRequirements: { minVcpu: 2 },
      resourceRequirementsJson: '{"minVcpu":8}',
    });

    expect(stored()).toEqual({ minVcpu: 2 });
  });

  it('rejects invalid input as a bad request without writing', async () => {
    await expect(
      create(db, { name: 'bad', resourceRequirements: { minVcpu: -1 } })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(rows()).toEqual([]);

    const { id } = await create(db, { name: 'kept', resourceRequirements: { minVcpu: 2 } });
    await expect(
      update(db, id, { name: 'must-not-save', resourceRequirementsJson: '{not json' })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(rows()[0]?.name).toBe('kept');
    expect(stored()).toEqual({ minVcpu: 2 });
  });
});
