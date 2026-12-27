import { describe, expect, it } from 'vitest';

import { settleAll } from '../../../src/durable-objects/task-runner/settle-all';
import { SessionRecoveryAuthorityRevokedError } from '../../../src/services/session-recovery-authority-revocation';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('settleAll', () => {
  it('resolves when every piece of work succeeds', async () => {
    await expect(settleAll([Promise.resolve(1), Promise.resolve('x')])).resolves.toBeUndefined();
  });

  it('does not reject until a still-running sibling has finished', async () => {
    const slow = deferred();
    let slowFinished = false;
    const sibling = slow.promise.then(() => {
      slowFinished = true;
    });
    const settled = settleAll([Promise.reject(new Error('fast failure')), sibling]);
    let rejected = false;
    settled.catch(() => {
      rejected = true;
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(rejected).toBe(false);

    slow.resolve();
    await expect(settled).rejects.toThrow('fast failure');
    expect(slowFinished).toBe(true);
  });

  it('rethrows a permanent failure ahead of an earlier transient one', async () => {
    const transient = new Error('D1 overloaded');
    const permanent = Object.assign(new Error('task gone'), { permanent: true });
    await expect(settleAll([Promise.reject(transient), Promise.reject(permanent)])).rejects.toBe(
      permanent
    );
  });

  it('treats a revoked recovery authority as permanent', async () => {
    const transient = new Error('network');
    const revoked = new SessionRecoveryAuthorityRevokedError('recovery_attempt_not_current');
    await expect(settleAll([Promise.reject(transient), Promise.reject(revoked)])).rejects.toBe(
      revoked
    );
  });

  it('rethrows the first failure when none is permanent', async () => {
    const first = new Error('first');
    const second = new Error('second');
    await expect(settleAll([Promise.reject(first), Promise.reject(second)])).rejects.toBe(first);
  });

  it('keeps a non-Error rejection reason', async () => {
    await expect(settleAll([Promise.reject('plain reason')])).rejects.toBe('plain reason');
  });
});
