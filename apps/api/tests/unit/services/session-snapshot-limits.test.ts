import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';
import { buildSleepInstruction } from '../../../src/routes/mcp/sleep-instructions';
import { updateAdminSettings } from '../../../src/services/admin-settings';
import { findAdminSetting } from '../../../src/services/admin-settings-registry';
import {
  __resetAdminSettingsCacheForTest,
  readAdminSettings,
} from '../../../src/services/admin-settings-resolution';
import { installBoxObjectUrlSigner } from '../../../src/services/r2-s3-client';
import {
  resolveSessionSnapshotConfig,
  resolveSessionSnapshotLimits,
  resolveSessionSnapshotRestoreConfig,
} from '../../../src/services/session-snapshot-limits';
import { createAdminSettingsEnv } from '../../helpers/admin-settings-env';

const MB = 1024 * 1024;
const GB = 1024 * MB;
let sqlite: Database.Database;
let env: Env;

function freshEnv(overrides: Partial<Env> = {}): Env {
  sqlite?.close();
  ({ sqlite, env } = createAdminSettingsEnv(overrides));
  return env;
}

async function save(changes: Array<{ name: string; value: number | null }>): Promise<void> {
  await updateAdminSettings(env, { changes: changes as never, actorUserId: 'admin' });
}

function manifestJson(homeBytes?: number, wipBytes?: number): string {
  return JSON.stringify({
    version: 1,
    artifacts: {
      ...(homeBytes === undefined ? {} : { home: { sizeBytes: homeBytes } }),
      ...(wipBytes === undefined ? {} : { wip: { sizeBytes: wipBytes } }),
    },
  });
}

beforeEach(() => {
  freshEnv();
});
afterEach(() => {
  installBoxObjectUrlSigner(null);
  sqlite.close();
});

describe('sleep save limits', () => {
  it('defaults to a 1 GiB save, a per-file limit that follows it, and 7 days', async () => {
    expect(await resolveSessionSnapshotLimits(env)).toEqual({
      ttlDays: 7,
      ttlDaysKnown: true,
      totalBudgetBytes: GB,
      entryThresholdBytes: GB,
    });
  });

  it('uses the older variables on an installation that has saved nothing', async () => {
    freshEnv({
      SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: String(300 * MB),
      SESSION_SNAPSHOT_ENTRY_THRESHOLD_BYTES: String(50 * MB),
      SESSION_SNAPSHOT_TTL_DAYS: '3',
    });
    expect(await resolveSessionSnapshotLimits(env)).toEqual({
      ttlDays: 3,
      ttlDaysKnown: true,
      totalBudgetBytes: 300 * MB,
      entryThresholdBytes: 50 * MB,
    });
  });

  it('keeps a variable the setting itself would refuse, as before', async () => {
    // 1234 bytes and 400 days are outside the settings' ranges. The variables always took any
    // positive number, so an installation that set them keeps what it had.
    freshEnv({ SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: '1234', SESSION_SNAPSHOT_TTL_DAYS: '400' });
    expect(await resolveSessionSnapshotLimits(env)).toEqual({
      ttlDays: 400,
      ttlDaysKnown: true,
      totalBudgetBytes: 1234,
      entryThresholdBytes: 1234,
    });
  });

  it('lets a saved setting win over the variable, without a deploy', async () => {
    freshEnv({
      SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: String(300 * MB),
      SESSION_SNAPSHOT_TTL_DAYS: '3',
    });
    await save([
      { name: 'sessionSnapshots.saveMaxMb', value: 2048 },
      { name: 'sessionSnapshots.keepDays', value: 30 },
    ]);
    expect(await resolveSessionSnapshotLimits(env)).toEqual({
      ttlDays: 30,
      ttlDaysKnown: true,
      totalBudgetBytes: 2 * GB,
      entryThresholdBytes: 2 * GB,
    });
  });

  it('resolves each value on its own', async () => {
    freshEnv({ SESSION_SNAPSHOT_TTL_DAYS: '3' });
    await save([{ name: 'sessionSnapshots.saveMaxMb', value: 512 }]);
    expect(await resolveSessionSnapshotLimits(env)).toMatchObject({
      ttlDays: 3,
      totalBudgetBytes: 512 * MB,
    });
  });

  it('keeps an explicit per-file variable under a saved save size', async () => {
    freshEnv({ SESSION_SNAPSHOT_ENTRY_THRESHOLD_BYTES: String(50 * MB) });
    await save([{ name: 'sessionSnapshots.saveMaxMb', value: 2048 }]);
    expect(await resolveSessionSnapshotLimits(env)).toMatchObject({
      totalBudgetBytes: 2 * GB,
      entryThresholdBytes: 50 * MB,
    });
  });

  it('refuses a save size or retention outside the range', async () => {
    for (const [name, value] of [
      ['sessionSnapshots.saveMaxMb', 255],
      ['sessionSnapshots.saveMaxMb', 2049],
      ['sessionSnapshots.keepDays', 0],
      ['sessionSnapshots.keepDays', 366],
    ] as const) {
      expect(findAdminSetting(name)?.validate(value)).toBe(false);
      await expect(save([{ name, value }])).rejects.toThrow();
    }
    expect(findAdminSetting('sessionSnapshots.saveMaxMb')?.validate(256)).toBe(true);
    expect(findAdminSetting('sessionSnapshots.saveMaxMb')?.validate(2048)).toBe(true);
    expect(findAdminSetting('sessionSnapshots.keepDays')?.validate(365)).toBe(true);
    // Nothing was saved, so the defaults still apply.
    expect(await resolveSessionSnapshotLimits(env)).toMatchObject({
      ttlDays: 7,
      totalBudgetBytes: GB,
    });
  });

  describe('when a setting cannot be read', () => {
    let warn: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => {
      warn.mockRestore();
    });

    /** The settings this resolver logged as unreadable, in order. */
    function unreadable(): string[] {
      return warn.mock.calls
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
        .filter((entry) => entry.event === 'session_snapshot.limits_unavailable')
        .map((entry) => String(entry.setting));
    }

    /** Makes every later settings read fail, as an unreachable database does. */
    function breakSettingsReads(): void {
      __resetAdminSettingsCacheForTest();
      vi.spyOn(env.DATABASE, 'prepare').mockImplementation(() => {
        throw new Error('D1 is unreachable');
      });
    }

    it('keeps saves for the longest allowed time when the retention cannot be read', async () => {
      freshEnv({
        SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: String(300 * MB),
        SESSION_SNAPSHOT_TTL_DAYS: '3',
      });
      breakSettingsReads();
      // An admin may have saved up to 365 days. Stamping the variable's 3 days on a save would
      // delete it early, so the unknown case keeps it for the longest an admin can set.
      expect(await resolveSessionSnapshotLimits(env)).toEqual({
        ttlDays: 365,
        ttlDaysKnown: false,
        totalBudgetBytes: 300 * MB,
        entryThresholdBytes: 300 * MB,
      });
      expect(unreadable()).toEqual(['sessionSnapshots.saveMaxMb', 'sessionSnapshots.keepDays']);
    });

    it('keeps the size it read last, and never a remembered retention', async () => {
      freshEnv({
        SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: String(300 * MB),
        SESSION_SNAPSHOT_TTL_DAYS: '3',
      });
      await save([
        { name: 'sessionSnapshots.saveMaxMb', value: 2048 },
        { name: 'sessionSnapshots.keepDays', value: 30 },
      ]);
      expect(await resolveSessionSnapshotLimits(env)).toEqual({
        ttlDays: 30,
        ttlDaysKnown: true,
        totalBudgetBytes: 2 * GB,
        entryThresholdBytes: 2 * GB,
      });
      expect(unreadable()).toEqual([]);

      breakSettingsReads();
      // The 30 days read a minute ago may be 365 by now: an admin can raise it on another
      // Worker. A remembered number would then delete saves early, so none is used.
      expect(await resolveSessionSnapshotLimits(env)).toEqual({
        ttlDays: 365,
        ttlDaysKnown: false,
        totalBudgetBytes: 2 * GB,
        entryThresholdBytes: 2 * GB,
      });
      expect(unreadable()).toEqual(['sessionSnapshots.saveMaxMb', 'sessionSnapshots.keepDays']);
    });

    it('remembers that no size was saved, so the variable still applies', async () => {
      freshEnv({ SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: String(300 * MB) });
      expect(await resolveSessionSnapshotLimits(env)).toMatchObject({
        totalBudgetBytes: 300 * MB,
      });
      breakSettingsReads();
      expect(await resolveSessionSnapshotLimits(env)).toMatchObject({
        totalBudgetBytes: 300 * MB,
        ttlDaysKnown: false,
      });
    });

    it('forgets a saved size once an admin resets it', async () => {
      freshEnv({ SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: String(300 * MB) });
      await save([{ name: 'sessionSnapshots.saveMaxMb', value: 2048 }]);
      expect(await resolveSessionSnapshotLimits(env)).toMatchObject({
        totalBudgetBytes: 2048 * MB,
      });
      await save([{ name: 'sessionSnapshots.saveMaxMb', value: null }]);
      expect(await resolveSessionSnapshotLimits(env)).toMatchObject({
        totalBudgetBytes: 300 * MB,
      });
      breakSettingsReads();
      // The size read last was "nothing saved", not the 2,048 MB from before the reset.
      expect(await resolveSessionSnapshotLimits(env)).toMatchObject({
        totalBudgetBytes: 300 * MB,
        ttlDaysKnown: false,
      });
    });

    it('keeps a variable above the longest setting', async () => {
      freshEnv({ SESSION_SNAPSHOT_TTL_DAYS: '400' });
      breakSettingsReads();
      expect(await resolveSessionSnapshotLimits(env)).toMatchObject({
        ttlDays: 400,
        ttlDaysKnown: false,
      });
    });

    it('reads the retention again as soon as it can', async () => {
      await save([{ name: 'sessionSnapshots.keepDays', value: 30 }]);
      const prepare = vi.spyOn(env.DATABASE, 'prepare');
      __resetAdminSettingsCacheForTest();
      prepare.mockImplementationOnce(() => {
        throw new Error('D1 is unreachable');
      });
      expect(await resolveSessionSnapshotLimits(env)).toMatchObject({
        ttlDays: 365,
        ttlDaysKnown: false,
      });
      expect(await resolveSessionSnapshotLimits(env)).toMatchObject({
        ttlDays: 30,
        ttlDaysKnown: true,
      });
    });

    it('does not let one unusable stored value hide the other setting', async () => {
      freshEnv({ SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: String(300 * MB) });
      await save([
        { name: 'sessionSnapshots.saveMaxMb', value: 512 },
        { name: 'sessionSnapshots.keepDays', value: 30 },
      ]);
      // A stored save size below the range, as an older or hand-edited row could hold.
      sqlite
        .prepare(
          "UPDATE platform_settings SET value = '5' WHERE key = 'sessionSnapshots.saveMaxMb'"
        )
        .run();
      __resetAdminSettingsCacheForTest();
      expect(await resolveSessionSnapshotLimits(env)).toEqual({
        ttlDays: 30,
        ttlDaysKnown: true,
        totalBudgetBytes: 300 * MB,
        entryThresholdBytes: 300 * MB,
      });
      expect(unreadable()).toEqual(['sessionSnapshots.saveMaxMb']);
    });

    it('tells an agent no number of days it cannot stand behind', async () => {
      await save([{ name: 'sessionSnapshots.keepDays', value: 30 }]);
      expect(await buildSleepInstruction(env)).toContain('kept for 30 days');
      breakSettingsReads();
      const text = await buildSleepInstruction(env);
      expect(text).toContain('A save is not kept for ever');
      expect(text).not.toMatch(/kept for \d+ days/);
      expect(text).not.toContain('365');
    });
  });

  it('never offers more than a box without its own store key can take in one upload', async () => {
    await save([{ name: 'sessionSnapshots.saveMaxMb', value: 2048 }]);
    installBoxObjectUrlSigner(() => ({ maxPutBytes: GB }) as never);
    expect(await resolveSessionSnapshotLimits(env)).toMatchObject({
      totalBudgetBytes: GB,
      entryThresholdBytes: GB,
    });
    // Control: the same setting, on a store that takes any size.
    installBoxObjectUrlSigner(null);
    expect(await resolveSessionSnapshotLimits(env)).toMatchObject({ totalBudgetBytes: 2 * GB });
  });

  it('adds the limits to the values only the environment sets', async () => {
    freshEnv({ SESSION_SNAPSHOT_R2_PREFIX: 'saves' });
    expect(await resolveSessionSnapshotConfig(env)).toEqual({
      ttlDays: 7,
      ttlDaysKnown: true,
      totalBudgetBytes: GB,
      entryThresholdBytes: GB,
      transferIdleTimeoutMs: 30_000,
      jsonBodyMaxBytes: 256 * 1024,
      r2Prefix: 'saves',
    });
  });
});

describe('what Admin → Settings shows before an admin saves a value', () => {
  /** One setting as `GET /api/admin/settings` lists it. */
  async function shown(name: string) {
    const view = await readAdminSettings(env, { fresh: true });
    const setting = view.settings.find((item) => item.name === name);
    if (!setting) throw new Error(name + ' is not listed');
    return { value: setting.value, source: setting.source, configured: setting.configured };
  }

  it('shows the older size variable in megabytes, which is the limit that applies', async () => {
    freshEnv({ SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: String(300 * MB) });
    expect(await shown('sessionSnapshots.saveMaxMb')).toEqual({
      value: 300,
      source: 'environment',
      configured: true,
    });
    expect((await resolveSessionSnapshotLimits(env)).totalBudgetBytes).toBe(300 * MB);

    // Control: without the variable the page shows the default, and the default applies.
    freshEnv();
    expect(await shown('sessionSnapshots.saveMaxMb')).toEqual({
      value: 1024,
      source: 'default',
      configured: false,
    });
    expect((await resolveSessionSnapshotLimits(env)).totalBudgetBytes).toBe(GB);
  });

  it('shows a variable outside the range of the setting, because it still applies', async () => {
    // 64 MB and 400 days cannot be saved as settings, and both are what the installation runs.
    freshEnv({
      SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: String(64 * MB),
      SESSION_SNAPSHOT_TTL_DAYS: '400',
    });
    expect(await shown('sessionSnapshots.saveMaxMb')).toMatchObject({
      value: 64,
      source: 'environment',
    });
    expect(await shown('sessionSnapshots.keepDays')).toMatchObject({
      value: 400,
      source: 'environment',
    });
    expect(await resolveSessionSnapshotLimits(env)).toMatchObject({
      totalBudgetBytes: 64 * MB,
      ttlDays: 400,
    });
  });

  it('rounds a size that is not a whole number of megabytes down', async () => {
    freshEnv({ SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: String(300 * MB + 5) });
    expect(await shown('sessionSnapshots.saveMaxMb')).toMatchObject({ value: 300 });

    // Under one megabyte shows as 0, which is nearer the truth than the default.
    freshEnv({ SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: '1234' });
    expect(await shown('sessionSnapshots.saveMaxMb')).toMatchObject({
      value: 0,
      source: 'environment',
    });
  });

  it.each(['0', '-5', 'many'])(
    'shows the default when the variable is %s, as the default then applies',
    async (raw) => {
      freshEnv({ SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: raw, SESSION_SNAPSHOT_TTL_DAYS: raw });
      expect(await shown('sessionSnapshots.saveMaxMb')).toMatchObject({
        value: 1024,
        source: 'default',
      });
      expect(await shown('sessionSnapshots.keepDays')).toMatchObject({
        value: 7,
        source: 'default',
      });
      expect(await resolveSessionSnapshotLimits(env)).toMatchObject({
        totalBudgetBytes: GB,
        ttlDays: 7,
      });
    }
  );

  it('shows a saved value in place of the variable', async () => {
    freshEnv({ SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: String(300 * MB) });
    await save([{ name: 'sessionSnapshots.saveMaxMb', value: 512 }]);
    expect(await shown('sessionSnapshots.saveMaxMb')).toEqual({
      value: 512,
      source: 'database',
      configured: true,
    });
    expect((await resolveSessionSnapshotLimits(env)).totalBudgetBytes).toBe(512 * MB);
  });
});

describe('restoring a save after the limit was lowered', () => {
  it('offers a stored save at its own size', async () => {
    await save([{ name: 'sessionSnapshots.saveMaxMb', value: 256 }]);
    const restore = await resolveSessionSnapshotRestoreConfig(env, {
      manifestJson: manifestJson(900 * MB, 40 * MB),
    });
    expect(restore.totalBudgetBytes).toBe(900 * MB);
    expect(restore.entryThresholdBytes).toBe(900 * MB);
  });

  it('counts the repository bundle when it is the larger artifact', async () => {
    await save([{ name: 'sessionSnapshots.saveMaxMb', value: 256 }]);
    const restore = await resolveSessionSnapshotRestoreConfig(env, {
      manifestJson: manifestJson(10 * MB, 700 * MB),
    });
    expect(restore.totalBudgetBytes).toBe(700 * MB);
  });

  it('keeps the current limit for a save that fits it, or records no sizes', async () => {
    await save([{ name: 'sessionSnapshots.saveMaxMb', value: 256 }]);
    for (const json of [manifestJson(10 * MB, 5 * MB), manifestJson(), null, 'not json']) {
      const restore = await resolveSessionSnapshotRestoreConfig(env, { manifestJson: json });
      expect(restore.totalBudgetBytes).toBe(256 * MB);
      expect(restore.entryThresholdBytes).toBe(256 * MB);
    }
  });
});

describe('what an agent is told about sleep', () => {
  it('quotes the saved settings', async () => {
    expect(await buildSleepInstruction(env)).toContain('about 1024 MB after compression');
    expect(await buildSleepInstruction(env)).toContain('kept for 7 days');
    await save([
      { name: 'sessionSnapshots.saveMaxMb', value: 512 },
      { name: 'sessionSnapshots.keepDays', value: 14 },
    ]);
    const text = await buildSleepInstruction(env);
    expect(text).toContain('about 512 MB after compression');
    expect(text).toContain('kept for 14 days');
  });
});
