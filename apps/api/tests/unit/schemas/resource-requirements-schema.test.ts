import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { CreateAgentProfileSchema } from '../../../src/schemas/agent-profiles';
import { CreateSkillSchema } from '../../../src/schemas/skills';
import { SubmitTaskSchema } from '../../../src/schemas/tasks';
import { CreateTriggerSchema } from '../../../src/schemas/triggers';

describe('resource requirements request schemas', () => {
  it.each(['macos', 'linux', 'any'])('keeps %s in each resource form', (requiredOs) => {
    const resourceRequirements = { requiredOs };
    expect(
      v.parse(SubmitTaskSchema, { message: 'build', resourceRequirements }).resourceRequirements
    ).toEqual(resourceRequirements);
    expect(
      v.parse(CreateAgentProfileSchema, { name: 'profile', resourceRequirements })
        .resourceRequirements
    ).toEqual(resourceRequirements);
    expect(
      v.parse(CreateSkillSchema, { name: 'skill', resourceRequirements }).resourceRequirements
    ).toEqual(resourceRequirements);
    expect(
      v.parse(CreateTriggerSchema, {
        name: 'build',
        sourceType: 'cron',
        promptTemplate: 'build',
        resourceRequirements,
      }).resourceRequirements
    ).toEqual(resourceRequirements);
  });

  it('accepts omitted, empty, explicit false, and disk zero resource inputs', () => {
    expect(
      v.safeParse(SubmitTaskSchema, { message: 'ship', resourceRequirements: {} }).success
    ).toBe(true);
    expect(v.safeParse(SubmitTaskSchema, { message: 'ship' }).success).toBe(true);
    expect(
      v.safeParse(SubmitTaskSchema, {
        message: 'ship',
        resourceRequirements: { minVcpu: 1, minMemoryGb: 0.5, minDiskGb: 0, exclusiveNode: false },
      }).success
    ).toBe(true);
  });

  it('accepts null as an explicit inheritance reset across profile, skill, trigger, and task adapters', () => {
    expect(
      v.safeParse(CreateAgentProfileSchema, { name: 'profile', resourceRequirements: null }).success
    ).toBe(true);
    expect(
      v.safeParse(CreateSkillSchema, { name: 'skill', resourceRequirements: null }).success
    ).toBe(true);
    expect(
      v.safeParse(CreateTriggerSchema, {
        name: 'Nightly',
        sourceType: 'cron',
        promptTemplate: 'run',
        resourceRequirements: null,
      }).success
    ).toBe(true);
    expect(
      v.safeParse(SubmitTaskSchema, { message: 'ship', resourceRequirements: null }).success
    ).toBe(true);
  });

  it('rejects zero CPU, zero memory, and malformed booleans', () => {
    for (const resourceRequirements of [
      { minVcpu: 0 },
      { minMemoryGb: 0 },
      { exclusiveNode: 'false' },
      { requiredOs: 'windows' },
      { requiredOs: null },
      [],
    ]) {
      expect(v.safeParse(SubmitTaskSchema, { message: 'ship', resourceRequirements }).success).toBe(
        false
      );
    }
  });

  it('ignores the retired maxCoTenants field from older clients instead of rejecting it', () => {
    const parsed = v.safeParse(SubmitTaskSchema, {
      message: 'ship',
      resourceRequirements: { minVcpu: 2, maxCoTenants: 0 },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.output.resourceRequirements).toEqual({ minVcpu: 2 });
    }
  });
});
