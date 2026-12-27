/**
 * What an installer-run installation's VM transport becomes on its next update, now that
 * Cloudflare Tunnel is the default. Uses the real recorded defaults, so changing the default
 * again fails here until the carry behaviour is reconsidered.
 */
import { describe, expect, it } from 'vitest';

import { carryDeployedVars } from './installer-engine-adoption';
import { OMITTED_WORKER_VAR_DEFAULTS } from './worker-var-defaults';

const defaults = { checkedIn: {}, code: OMITTED_WORKER_VAR_DEFAULTS };

describe('VM_AGENT_TRANSPORT across an installer update', () => {
  it('records Cloudflare Tunnel as the default', () => {
    expect(OMITTED_WORKER_VAR_DEFAULTS.VM_AGENT_TRANSPORT).toBe('cloudflare-tunnel');
  });

  it('drops a deployed cloudflare-tunnel, which now equals the default', () => {
    const env: NodeJS.ProcessEnv = {};
    const carried = carryDeployedVars(
      env,
      { VM_AGENT_TRANSPORT: 'cloudflare-tunnel', REQUIRE_APPROVAL: 'false' },
      defaults
    );
    expect(env.VM_AGENT_TRANSPORT).toBeUndefined();
    // Liveness: a real override in the same pass is still carried.
    expect(carried).toEqual(['REQUIRE_APPROVAL']);
  });

  it('keeps an explicit vm-public-dns opt-out', () => {
    const env: NodeJS.ProcessEnv = {};
    expect(carryDeployedVars(env, { VM_AGENT_TRANSPORT: 'vm-public-dns' }, defaults)).toEqual([
      'VM_AGENT_TRANSPORT',
    ]);
    expect(env.VM_AGENT_TRANSPORT).toBe('vm-public-dns');
  });

  it('gives an installation that never set it no binding, so it follows the default', () => {
    const env: NodeJS.ProcessEnv = {};
    expect(carryDeployedVars(env, { REQUIRE_APPROVAL: 'false' }, defaults)).toEqual([
      'REQUIRE_APPROVAL',
    ]);
    expect(env.VM_AGENT_TRANSPORT).toBeUndefined();
  });
});
