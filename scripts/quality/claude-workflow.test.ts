import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { workflowSource } from './workflow-test-helpers.js';

// Static workflow contract: action defaults must not silently remove fork handling
// or weaken the safeguards around code from outside contributors.
const workflow = parse(workflowSource('claude.yml'));
const steps = workflow.jobs.claude.steps;
const claude = steps.find((step: { id?: string }) => step.id === 'claude');

describe('maintainer-triggered Claude workflow', () => {
  it('explicitly preserves fork handling with untrusted PR restrictions', () => {
    expect(claude.with.allow_fork_prs).toBe('true');
    expect(claude.with.restrict_untrusted_prs).toBe('true');
  });

  it('keeps the existing narrow actor policy without permission bypasses', () => {
    expect(claude.with.allowed_bots).toBe('simple-agent-manager');
    expect(claude.with.allowed_non_write_users).toBeUndefined();
    expect(claude.with.claude_args).toBeUndefined();
    expect(claude.with.settings).toBeUndefined();
  });

  it('checks out the base ref before invoking the action', () => {
    const checkout = steps.find((step: { uses?: string }) =>
      step.uses?.startsWith('actions/checkout@')
    );
    expect(checkout).toBeDefined();
    expect(checkout.with.ref).toBeUndefined();
    expect(steps.indexOf(checkout)).toBeLessThan(steps.indexOf(claude));
  });
});
