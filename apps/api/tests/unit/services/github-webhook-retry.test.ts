import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';
import { AdminSettingsUnavailableError } from '../../../src/services/admin-settings-cache';
import { githubWebhookRecovery } from '../../../src/services/github-webhook-retry';

const setting = vi.hoisted(() => vi.fn());
vi.mock('../../../src/services/admin-settings', () => ({ resolveAdminSetting: setting }));
const env = {} as Env;
const transient = () => new Error('D1_ERROR: Network connection lost.');
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setting.mockReset();
});

function settings(attempts = 3, windowMs = 2000) {
  setting.mockImplementation(async (_env: Env, name: string) =>
    name.endsWith('Attempts') ? attempts : windowMs
  );
}

describe('request-wide GitHub webhook recovery budget', () => {
  it('starts neither settings nor work when the request already expired', async () => {
    const controller = new AbortController();
    controller.abort(new Error('expired'));
    const operation = vi.fn();
    await expect(
      githubWebhookRecovery(env, controller.signal)('secret', operation)
    ).rejects.toThrow('expired');
    expect(operation).not.toHaveBeenCalled();
    expect(setting).not.toHaveBeenCalled();
  });
  it('loads one shared configuration budget before healthy steps', async () => {
    settings();
    const recover = githubWebhookRecovery(env);
    expect(await recover('secret', async () => 'ok')).toBe('ok');
    expect(await recover('project_events', async () => true)).toBe(true);
    expect(setting).toHaveBeenCalledTimes(2);
  });

  it('retries sanitized config failures using category only, without retaining diagnostic causes', async () => {
    settings();
    const driver = new Error('D1_ERROR: Network connection lost.');
    const query = new Error('Failed query: PRIVATE_PARAMETER_CANARY', { cause: driver });
    const sanitized = new AdminSettingsUnavailableError(new AdminSettingsUnavailableError(query));
    expect(sanitized.d1Category).toBe('d1_transient');
    expect(sanitized.cause).toBeUndefined();
    expect(JSON.stringify(sanitized)).not.toContain('PRIVATE_PARAMETER_CANARY');
    const operation = vi.fn().mockRejectedValueOnce(sanitized).mockResolvedValue('durable');
    expect(await githubWebhookRecovery(env)('secret', operation)).toBe('durable');
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it('never retries a sanitized non-transient config failure', async () => {
    const failure = new AdminSettingsUnavailableError(
      new Error('D1_ERROR: no such table: synthetic_missing')
    );
    const operation = vi.fn().mockRejectedValue(failure);
    await expect(githubWebhookRecovery(env)('secret', operation)).rejects.toMatchObject({
      statusCode: 503,
      step: 'secret',
    });
    expect(operation).toHaveBeenCalledTimes(1);
    expect(setting).toHaveBeenCalledTimes(2);
  });

  it('shares failures across bootstrap and intake and sanitizes the exhausted error', async () => {
    settings();
    const recover = githubWebhookRecovery(env);
    const first = vi.fn().mockRejectedValueOnce(transient()).mockResolvedValue('durable');
    expect(await recover('secret', first)).toBe('durable');
    const failure = transient();
    const next = vi.fn().mockRejectedValue(failure);
    await expect(recover('trigger_intake', next)).rejects.toMatchObject({
      statusCode: 503,
      step: 'trigger_intake',
      category: 'network',
    });
    expect(first).toHaveBeenCalledTimes(2);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('bounds total configuration lookup time and preserves the original intake failure', async () => {
    vi.useFakeTimers();
    setting.mockImplementation(() => new Promise(() => {}));
    const failure = transient();
    const operation = vi.fn().mockRejectedValue(failure);
    const result = githubWebhookRecovery(env)('trigger_intake', operation).catch(
      (error: unknown) => error
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toMatchObject({ statusCode: 503, category: 'network' });
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('does not start another retry once configuration resolution used the window', async () => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    setting.mockImplementation(
      (_env: Env, name: string) =>
        new Promise((resolve) =>
          setTimeout(() => resolve(name.endsWith('Attempts') ? 5 : 5000), 100)
        )
    );
    const operation = vi.fn().mockRejectedValue(transient());
    const result = githubWebhookRecovery(env)('trigger_intake', operation).catch((error) => error);
    await vi.advanceTimersByTimeAsync(0);
    now = 5000;
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toMatchObject({ statusCode: 503 });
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
    await recover('secret', first);
    const second = vi
      .fn()
      .mockRejectedValueOnce(transient())
      .mockImplementation(async () => {
        now = 5000;
        return true;
      });
    await recover('project_events', second);
    const third = vi.fn().mockRejectedValue(transient());
    await expect(recover('trigger_intake', third)).rejects.toThrow();
    expect(second).toHaveBeenCalledTimes(2);
    expect(third).toHaveBeenCalledTimes(1);
  });
});
