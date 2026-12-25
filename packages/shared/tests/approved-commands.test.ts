import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import {
  type ApprovedCommandDefinition,
  approvedCommandsSchema,
  type CommandEvidence,
  commandPrerequisites,
} from '../src/approved-commands';

const command = (name: string, requires: string[] = []): ApprovedCommandDefinition => ({
  name,
  argv: ['node', 'check.mjs'],
  requires,
  timeoutMs: 30000,
});
const test = command('test');
const lint = command('lint');
const build = command('build', ['test']);
const sample = {
  ...command('sample', ['build', 'lint']),
  secretName: 'REFERENCE_KEY',
  setupArgv: ['node', 'sample.mjs'],
};
const definitions = [sample, lint, test, build];
const run = (name: string, id: string, prerequisiteIds: string[] = []): CommandEvidence => ({
  name,
  id,
  revisionId: 'r1',
  status: 'passed',
  commitSha: 'a'.repeat(40),
  prerequisiteIds,
});
const t = run('test', 't1');
const b = run('build', 'b1', ['t1']);
const l = run('lint', 'l1');
function eligible(...runs: CommandEvidence[]) {
  return commandPrerequisites(definitions, 'sample', 'r1', runs);
}

describe('approved commands', () => {
  it('accepts unordered definitions and an explicit keyless setup before a keyed command', () => {
    expect(v.parse(approvedCommandsSchema, definitions)).toEqual(definitions);
  });
  it.each(
    [
      [],
      [test, test],
      [sample],
      [command('one', ['one'])],
      [command('a', ['b']), command('b', ['a'])],
      [test, command('a', ['test', 'test'])],
      [{ ...test, argv: [] }],
      [{ ...test, argv: ['node', '界'.repeat(1500)] }],
      [{ ...test, argv: ['X=value'] }],
      [{ ...test, setupArgv: ['--help'] }],
      [test, { ...build, secretName: 'constructor' }],
      [test, { ...build, secretName: 'prototype' }],
      [{ ...test, argv: ['a\0b'] }],
      [{ ...test, timeoutMs: -1 }],
      [{ ...test, secretName: 'KEY' }],
      [{ ...test, env: { SECRET: 'no' } }],
      [{ ...test, name: '\n' }],
      [{ ...test, setupArgv: [] }],
    ].map((commands) => ({ commands }))
  )('rejects invalid proposals %#', ({ commands }) => {
    expect(v.safeParse(approvedCommandsSchema, commands).success).toBe(false);
  });
  it('requires all current passes but allows a clean wake', () => {
    expect(eligible(t, b, l)).toEqual({
      ok: true,
      commitSha: t.commitSha,
      prerequisiteIds: ['b1', 'l1'],
    });
    expect(eligible(t, b)).toEqual({ ok: false, blockedBy: 'lint' });
    expect(eligible(b, l)).toEqual({ ok: false, blockedBy: 'test' });
    expect(eligible(t, b, { ...l, commitSha: 'b'.repeat(40) }).ok).toBe(false);
    expect(eligible(t, b, { ...l, revisionId: 'stale' }).ok).toBe(false);
    expect(eligible(t, b, { ...l, commitSha: null }).ok).toBe(false);
  });
  it('rejects stale descendants even when a rerun passes on the same commit', () => {
    expect(eligible({ ...t, id: 't2' }, b, l)).toEqual({ ok: false, blockedBy: 'build' });
    expect(eligible(t, { ...b, prerequisiteIds: [] }, l).ok).toBe(false);
  });
  it.each(['running', 'failed', 'cancelled', 'timed_out', 'interrupted'] as const)(
    'blocks a %s rerun',
    (status) => {
      expect(eligible({ ...t, status }, b, l).ok).toBe(false);
    }
  );
  it('never guesses which of two records is current or accepts an unknown command', () => {
    expect(eligible(t, b, l, { ...t, id: 't2' }).ok).toBe(false);
    expect(commandPrerequisites(definitions, 'missing', 'r1', []).ok).toBe(false);
    expect(commandPrerequisites(definitions, 'test', 'r1', [])).toEqual({
      ok: true,
      commitSha: null,
      prerequisiteIds: [],
    });
  });
});
