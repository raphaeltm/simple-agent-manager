import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';
import { githubWebhookRecovery } from '../../../src/services/github-webhook-retry';

const setting = vi.hoisted(() => vi.fn());
vi.mock('../../../src/services/admin-settings', () => ({ resolveAdminSetting: setting }));
const env = {} as Env;
const transient = () => new Error('D1_ERROR: Network connection lost.');
afterEach(() => {
  vi.restoreAllMocks();
  setting.mockReset();
});

function settings(attempts = 3, windowMs = 2000) {
  setting.mockImplementation(async (_env: Env, name: string) =>
    name.endsWith('Attempts') ? attempts : windowMs
  );
}

describe('request-wide GitHub webhook recovery budget', () => {
  it('adds no configuration reads on healthy requests', async () => {
    const recover = githubWebhookRecovery(env);
    expect(await recover('first', async () => 'ok')).toBe('ok');
    expect(await recover('second', async () => true)).toBe(true);
    expect(setting).not.toHaveBeenCalled();
  });

  it('shares failures across intake steps and preserves the exhausted error', async () => {
    settings();
    const recover = githubWebhookRecovery(env);
    const first = vi.fn().mockRejectedValueOnce(transient()).mockResolvedValue('durable');
    expect(await recover('first', first)).toBe('durable');
    const failure = transient();
    const next = vi.fn().mockRejectedValue(failure);
    await expect(recover('next', next)).rejects.toBe(failure);
    expect(first).toHaveBeenCalledTimes(2);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('does not start another retry once configuration resolution used the window', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    setting.mockImplementation(async (_env: Env, name: string) => {
      now = 5000;
      return name.endsWith('Attempts') ? 5 : 5000;
    });
    const operation = vi.fn().mockRejectedValue(transient());
    await expect(githubWebhookRecovery(env)('intake', operation)).rejects.toThrow();
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('allows the last retry inside the window and refuses the next at its boundary', async () => {
    settings(5, 5000);
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const recover = githubWebhookRecovery(env);
    const first = vi
      .fn()
      .mockRejectedValueOnce(transient())
      .mockImplementation(async () => {
        now = 4999;
        return true;
      });
    await recover('first', first);
    const second = vi
      .fn()
      .mockRejectedValueOnce(transient())
      .mockImplementation(async () => {
        now = 5000;
        return true;
      });
    await recover('second', second);
    const third = vi.fn().mockRejectedValue(transient());
    await expect(recover('third', third)).rejects.toThrow();
    expect(second).toHaveBeenCalledTimes(2);
    expect(third).toHaveBeenCalledTimes(1);
  });
});
