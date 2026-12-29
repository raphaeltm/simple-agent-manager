import { describe, expect, it, vi } from 'vitest';

// Model the owner adding a real third service to the canonical registry. Neither consumer
// gets a separate name allowlist: this is the same read boundary both use in production.
vi.mock('../deploy/staging-service-lib.mjs', () => ({
  readConfig: () => ({ staging: {}, staging2: {}, staging3: {} }),
}));

import { verifyRecord, videoRecord } from './check-staging-video';
import { parseVideoPlan } from './prepare-staging-video';

const library = 'https://app.example/projects/01AAAAAAAAAAAAAAAAAAAAAAAA/library';
const head = 'a'.repeat(40);
const scenes = [
  { label: 'Why', text: 'Another staging installation needs usable proof.' },
  { label: 'Change', text: 'Both tools read the installation registry.' },
  { label: 'Proof', text: 'The third installation passes the same gate.' },
].map((cue) => ({ ...cue, source: 'capture.mp4', start: 0, seconds: 2 }));

function receipt(installation: string) {
  return videoRecord({
    pr: 1,
    head,
    installation,
    duration: 6,
    sha256: 'b'.repeat(64),
    url: library + '?preview=01' + 'A'.repeat(24),
    cues: scenes.map(({ label, text }, index) => ({ at: index * 2, label, text })),
  });
}

describe('registered staging installation names across the proof producer and CI gate', () => {
  it.each(['staging', 'staging2', 'staging3'])('accepts registered %s end to end', (name) => {
    const plan = parseVideoPlan({ pr: 1, installation: name, scenes });
    expect(plan.installation).toBe(name);
    expect(() => verifyRecord(receipt(plan.installation), 1, head, library)).not.toThrow();
  });

  it.each(['production', 'staging4', 'staging3-attacker', 'Staging3', 'staging3\n'])(
    'rejects unregistered or malformed %j in both tools',
    (name) => {
      expect(() => parseVideoPlan({ pr: 1, installation: name, scenes })).toThrow();
      expect(() => verifyRecord(receipt(name), 1, head, library)).toThrow();
    }
  );
});
