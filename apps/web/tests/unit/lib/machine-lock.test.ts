/**
 * The page and the machine have to agree on these values without ever comparing them. The machine's
 * side has the same ones: `TestLockAgreesWithThePage` in packages/vm-agent/internal/machine/lock_test.go.
 */
import { describe, expect, it } from 'vitest';

import {
  lockSetupId,
  readLockCode,
  signLockPasskey,
  updateChallenge,
} from '../../../src/lib/machine-lock';

const CODE = '0123456789ABCDEF';

describe('the lock of a machine', () => {
  it('signs a new passkey as the machine expects', async () => {
    const passkey = {
      passkeyId: 'key-1',
      publicKey: 'cHVibGlj',
      algorithm: -7 as const,
      name: 'My phone ☎',
    };
    expect(await lockSetupId(CODE)).toBe(
      '508bbd4e6a940d5febc048cc9c2301f82f593f46a7f038248f776285b6ba3924'
    );
    expect(await signLockPasskey(CODE, 'NODE1', passkey)).toEqual({
      ...passkey,
      setupId: '508bbd4e6a940d5febc048cc9c2301f82f593f46a7f038248f776285b6ba3924',
      mac: '419bdd41f71a7c0783e2ebc042f5edf3ee28205aea14c20d70b83bc7b6ffe677',
    });
  });

  it('has a passkey sign this machine, this tool and this nonce', () => {
    expect(updateChallenge('NODE1', 'docker', 'nonce-1')).toBe(
      'c2FtLW1hY2hpbmUtdXBkYXRlLXYxCk5PREUxCmRvY2tlcgpub25jZS0x'
    );
  });

  it.each([
    ['0123-4567-89AB-CDEF', CODE],
    [' 0123 4567 89ab cdef ', CODE],
    ['oi23-4567-89AB-CDEF', '0123456789ABCDEF'],
    ['0L23-4567-89AB-CDEF', '0123456789ABCDEF'],
    ['0123-4567-89AB-CDE', null],
    ['0123-4567-89AB-CDEFG', null],
    ['U123-4567-89AB-CDEF', null],
    ['', null],
  ])('reads the typed code %j', (typed, code) => {
    expect(readLockCode(typed)).toBe(code);
  });
});
