import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { redactForkHistory } from '../../../src/services/archived-chat-fork';
import { diagnosticIncidentSignature } from '../../../src/services/diagnostic-incident-dedup';
import { redactSensitiveData } from '../../../src/services/observability';
import { platformErrorSignature } from '../../../src/services/platform-feedback-triage/grouping';

/** Environment-report scrubbing must not alter existing history or incident identity. */
describe('environment report redaction scope', () => {
  it.each([
    [
      "The token: 'tis stale. We decided to use plan B and drop the cache.\nNext step: rebuild the index.",
      'We decided to use plan B and drop the cache.\nNext step: rebuild the index.',
    ],
    [
      'password: { cut off here\nDecision: ship on Friday.',
      'cut off here\nDecision: ship on Friday.',
    ],
  ])(
    'keeps later fork-history text after an incomplete credential-like label',
    (input, laterText) => {
      expect(redactForkHistory(input)).toContain(laterText);
    }
  );

  it.each([
    'Callback token: expired',
    'Failed authorization: workspace mismatch for node, retry later',
  ])('preserves established diagnostic and triage signatures for %s', async (message) => {
    // These messages have no variable tokens under the established normalizers.
    const expected = createHash('sha256').update(`api\n${message.toLowerCase()}`).digest('hex');
    expect(await diagnosticIncidentSignature('api', message)).toBe(expected);
    expect(await platformErrorSignature('api', message)).toBe(expected);
  });

  it('keeps ordinary observability metadata and diagnosis readable', () => {
    expect(
      redactSensitiveData({
        ownerUserId: 'owner-reference',
        credential: 'hetzner',
        message: 'userId=abc missing credential: hetzner',
      })
    ).toEqual({
      ownerUserId: 'owner-reference',
      credential: 'hetzner',
      message: 'userId=abc missing credential: hetzner',
    });
  });
});
