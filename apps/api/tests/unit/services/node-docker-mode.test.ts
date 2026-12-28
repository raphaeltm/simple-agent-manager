import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Env } from '../../../src/env';
import { updateAdminSettings } from '../../../src/services/admin-settings';
import {
  dockerModeReportUpdate,
  MAX_DOCKER_MODE_PROBLEM_LENGTH,
    nodeDockerModeRefusal,
  readReportedDockerMode,
  recordedDockerMode,
  resolveNewNodeDockerMode,
} from '../../../src/services/node-docker-mode';
import { createAdminSettingsEnv } from '../../helpers/admin-settings-env';

const workspaceVm = { id: 'node-1', runtime: 'vm', nodeClass: 'managed', nodeRole: 'workspace' };

describe('resolveNewNodeDockerMode through the real settings resolver', () => {
  let sqlite: Database.Database;
  let env: Env;
  beforeEach(() => {
    ({ sqlite, env } = createAdminSettingsEnv());
  });
  afterEach(() => {
    if (sqlite.open) sqlite.close();
  });

  it('is off by default', async () => {
    expect(await resolveNewNodeDockerMode(env, workspaceVm)).toBeNull();
  });

  it('is rootless for a rented workspace VM once an admin turns it on', async () => {
    await updateAdminSettings(env, {
      changes: [{ name: 'vmWorkspaces.rootlessDocker', value: true }],
      actorUserId: 'admin',
    });
    expect(await resolveNewNodeDockerMode(env, workspaceVm)).toBe('rootless');
    // A legacy NULL role is a workspace node.
    expect(await resolveNewNodeDockerMode(env, { ...workspaceVm, nodeRole: null })).toBe(
      'rootless'
    );
  });

  it.each([
    ['own machine', { ...workspaceVm, nodeClass: 'user-owned' }],
    ['deployment node', { ...workspaceVm, nodeRole: 'deployment' }],
    ['Instant', { ...workspaceVm, runtime: 'cf-container' }],
  ])('never applies to a %s', async (_name, node) => {
    await updateAdminSettings(env, {
      changes: [{ name: 'vmWorkspaces.rootlessDocker', value: true }],
      actorUserId: 'admin',
    });
    expect(await resolveNewNodeDockerMode(env, node)).toBeNull();
  });

  it('is off when the settings store cannot be read', async () => {
    const outage = createAdminSettingsEnv();
    outage.sqlite.close();
    expect(await resolveNewNodeDockerMode(outage.env, workspaceVm)).toBeNull();
  });
});

describe('nodeDockerModeRefusal', () => {
  it.each([
    // recorded, applied, problem, refusal
    [null, null, null, null],
    [null, 'root', null, null],
    [null, 'rootless', null, 'docker_mode_diverged'],
    [null, 'something-else', null, 'docker_mode_diverged'],
    [null, 'root', 'disk full', 'docker_mode_problem'],
    ['rootless', null, null, 'docker_mode_unreported'],
    ['rootless', 'rootless', null, null],
    ['rootless', 'root', null, 'docker_mode_diverged'],
    ['rootless', 'rootless', 'metadata block missing', 'docker_mode_problem'],
  ])('recorded %s, applied %s, problem %s -> %s', (recorded, applied, problem, refusal) => {
    expect(
      nodeDockerModeRefusal({
        dockerMode: recorded,
        dockerModeApplied: applied,
        dockerModeProblem: problem,
      })
    ).toBe(refusal);
  });

  it('reads only the known mode as recorded rootless', () => {
    expect(recordedDockerMode('rootless')).toBe('rootless');
    expect(recordedDockerMode('Rootless')).toBeNull();
    expect(recordedDockerMode(null)).toBeNull();
  });
});

describe('reading an agent report', () => {
  it('trims, clips and drops empty values', () => {
    expect(readReportedDockerMode({ dockerMode: ' rootless ', dockerModeProblem: '  ' })).toEqual({
      applied: 'rootless',
      problem: null,
    });
    const long = 'x'.repeat(MAX_DOCKER_MODE_PROBLEM_LENGTH * 2);
    expect(
      readReportedDockerMode({ dockerMode: 'rootless', dockerModeProblem: long }).problem
    ).toHaveLength(MAX_DOCKER_MODE_PROBLEM_LENGTH);
    expect(readReportedDockerMode({ dockerMode: 7, dockerModeProblem: {} })).toEqual({
      applied: null,
      problem: null,
    });
  });

  it('writes nothing when the agent sends no mode, and the whole report when it does', () => {
    const node = {
      dockerMode: 'rootless',
      dockerModeApplied: 'rootless',
      dockerModeProblem: 'old',
    };
    expect(dockerModeReportUpdate('node-1', node, {})).toEqual({});
    expect(dockerModeReportUpdate('node-1', node, { dockerModeProblem: 'only problem' })).toEqual(
      {}
    );
    expect(dockerModeReportUpdate('node-1', node, { dockerMode: 'rootless' })).toEqual({
      dockerModeApplied: 'rootless',
      dockerModeProblem: null,
    });
  });

});
