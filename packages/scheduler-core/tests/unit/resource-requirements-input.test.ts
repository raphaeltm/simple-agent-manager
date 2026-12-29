import { resolveResourceReservation } from '@simple-agent-manager/shared';
import { describe, expect, it } from 'vitest';

import {
  createPersistedTaskResourcePlanJson,
  normalizeResourceRequirementsInput,
  parseStoredResolvedReservationJson,
  parseStoredResourceRequirementsJson,
  readPersistedTaskResourcePlan,
  serializeModernResourceRequirementsInput,
  serializeResourceRequirementsInput,
} from '../../src';

describe('resource requirements input validation', () => {
  it.each(['macos', 'linux', 'any'] as const)(
    'preserves %s across plan and provenance reads',
    (requiredOs) => {
      const ids = { taskId: 't', projectId: 'p', userId: 'u', skillId: 's' };
      const layers = { task: { minVcpu: 1 }, skill: { requiredOs } };
      const resolvedReservation = resolveResourceReservation(layers, ids);
      const resourceRequirementPlanJson = createPersistedTaskResourcePlanJson({
        layers,
        resolvedReservation,
      });
      // Older readers reject unknown versions instead of dropping the OS on wake.
      expect(JSON.parse(resourceRequirementPlanJson).version).toBe(2);
      expect(readPersistedTaskResourcePlan({ ...ids, resourceRequirementPlanJson }).source).toBe(
        'plan-v2'
      );
      for (const stored of [
        { resourceRequirementPlanJson },
        { resolvedReservationJson: JSON.stringify(resolvedReservation) },
      ]) {
        const read = readPersistedTaskResourcePlan({ ...ids, ...stored });
        expect(read.layers).toEqual(layers);
        expect(read.resolvedReservation).toMatchObject({
          requiredOs,
          fieldProvenance: { requiredOs: { source: 'skill', sourceId: 's', value: requiredOs } },
        });
      }
    }
  );

  it('rejects plans from unsupported readers', () => {
    const ids = { taskId: 't', projectId: 'p', userId: 'u' };
    expect(() =>
      readPersistedTaskResourcePlan({
        ...ids,
        resourceRequirementPlanJson: JSON.stringify({ version: 3, intent: {} }),
      })
    ).toThrow(/unsupported resourceRequirementPlanJson version/);
  });

  it('rejects invalid OS in stored requirements, reservation and provenance', () => {
    const base = resolveResourceReservation({});
    expect(() => parseStoredResourceRequirementsJson('{"requiredOs":"windows"}')).toThrow(
      /requiredOs/
    );
    expect(() =>
      parseStoredResolvedReservationJson(JSON.stringify({ ...base, requiredOs: false }))
    ).toThrow(/requiredOs/);
    const fieldProvenance = { requiredOs: { source: 'task', value: 'darwin' } };
    expect(() =>
      parseStoredResolvedReservationJson(JSON.stringify({ ...base, fieldProvenance }))
    ).toThrow(/requiredOs/);
  });

  it('accepts current reservations and drops the retired maxCoTenants key from legacy rows', () => {
    const stored = {
      version: 3,
      cpuMillis: 250,
      memoryMb: 256,
      diskMb: 1_024,
      exclusiveNode: false,
      source: 'task',
      sourceId: 'environment-1',
    };
    expect(parseStoredResolvedReservationJson(JSON.stringify(stored))).toMatchObject({
      cpuMillis: 250,
      memoryMb: 256,
      diskMb: 1_024,
      exclusiveNode: false,
    });
    const legacy = parseStoredResolvedReservationJson(
      JSON.stringify({ ...stored, version: 2, maxCoTenants: 2 })
    );
    expect(legacy).toMatchObject({ cpuMillis: 250, version: 2 });
    expect(legacy).not.toHaveProperty('maxCoTenants');
  });

  it('preserves supported modern fields, explicit false, and disk zero', () => {
    const result = normalizeResourceRequirementsInput({
      minVcpu: 4,
      minMemoryGb: 16,
      minDiskGb: 0,
      exclusiveNode: false,
      legacyNote: 'ignored',
      maxCoTenants: 3,
    });

    expect(result).toEqual({
      minVcpu: 4,
      minMemoryGb: 16,
      minDiskGb: 0,
      exclusiveNode: false,
    });
  });

  it('ignores inherited and unknown fields before serializing', () => {
    const inherited = Object.create({ minVcpu: 64 });
    inherited.minMemoryGb = 16;
    inherited.extra = 'ignored';

    expect(normalizeResourceRequirementsInput(inherited)).toEqual({ minMemoryGb: 16 });
    expect(serializeResourceRequirementsInput(inherited)).toBe('{"minMemoryGb":16}');
  });

  it('normalizes JSON strings for persisted compatibility fields', () => {
    expect(
      serializeResourceRequirementsInput(
        '{"minVcpu":2,"exclusiveNode":false}',
        'resourceRequirementsJson'
      )
    ).toBe('{"minVcpu":2,"exclusiveNode":false}');
  });

  it('rejects JSON strings on modern resourceRequirements fields', () => {
    expect(() =>
      serializeModernResourceRequirementsInput('{"minVcpu":2}', 'resourceRequirements')
    ).toThrow(/resourceRequirements must be an object or null/);
    expect(() => serializeModernResourceRequirementsInput([], 'resourceRequirements')).toThrow(
      /resourceRequirements must be an object or null/
    );
    expect(serializeModernResourceRequirementsInput(null, 'resourceRequirements')).toBeNull();
    expect(
      serializeModernResourceRequirementsInput(
        { minVcpu: 2, exclusiveNode: false, minDiskGb: 0 },
        'resourceRequirements'
      )
    ).toBe('{"minVcpu":2,"minDiskGb":0,"exclusiveNode":false}');
  });

  it('rejects malformed known fields', () => {
    for (const value of [
      { minVcpu: -1 },
      { minVcpu: 0 },
      { minMemoryGb: Number.NaN },
      { minDiskGb: Number.POSITIVE_INFINITY },
      { exclusiveNode: 'false' },
      [],
    ]) {
      expect(() => normalizeResourceRequirementsInput(value)).toThrow();
    }
  });

  it('keeps null and omitted semantics in API adapters', () => {
    expect(serializeResourceRequirementsInput(null)).toBeNull();
    expect(serializeResourceRequirementsInput('')).toBeNull();
    expect(parseStoredResourceRequirementsJson(null)).toBeUndefined();
    expect(parseStoredResourceRequirementsJson(undefined)).toBeUndefined();
  });

  it('rejects malformed stored resource JSON instead of wiping intent', () => {
    expect(() => parseStoredResourceRequirementsJson('{"minVcpu":0}')).toThrow(
      /resourceRequirementsJson is malformed/
    );
    expect(() => parseStoredResourceRequirementsJson('not-json')).toThrow(
      /resourceRequirementsJson is malformed/
    );
  });

  it('round-trips versioned task resource plans with inherited layer identity', () => {
    const layers = {
      skill: { minVcpu: 4 },
      agentProfile: { minMemoryGb: 12 },
      project: { minDiskGb: 0, exclusiveNode: false },
    };
    const resolvedReservation = resolveResourceReservation(layers, {
      taskId: 'task-1',
      skillId: 'skill-1',
      agentProfileId: 'profile-1',
      projectId: 'project-1',
      userId: 'user-1',
    });

    const planJson = createPersistedTaskResourcePlanJson({
      layers,
      resolvedReservation,
      requestedVmSize: 'large',
      requestedVmSizeSource: 'skill',
    });
    const read = readPersistedTaskResourcePlan({
      taskId: 'task-1',
      projectId: 'project-1',
      userId: 'user-1',
      resourceRequirementPlanJson: planJson,
      resourceRequirementsJson: '{"minVcpu":4}',
      resourceRequirementsSource: 'skill',
      resolvedReservationJson: JSON.stringify(resolvedReservation),
      requestedVmSize: 'small',
      requestedVmSizeSource: 'project',
    });

    expect(read.source).toBe('plan-v1');
    expect(read.layers).toEqual(layers);
    expect(read.resolvedReservation).toMatchObject({
      cpuMillis: 4000,
      memoryMb: 12 * 1024,
      diskMb: 0,
      exclusiveNode: false,
    });
    expect(read.resolvedReservation?.fieldProvenance?.minVcpu).toMatchObject({
      source: 'skill',
      value: 4,
    });
    expect(read.resolvedReservation?.fieldProvenance?.minMemoryGb).toMatchObject({
      source: 'agent-profile',
      value: 12,
    });
    expect(read.requestedVmSize).toBe('large');
    expect(read.requestedVmSizeSource).toBe('skill');
  });

  it('reconstructs old rows from resolved reservation provenance without guessing legacy JSON is task input', () => {
    const oldReservation = resolveResourceReservation(
      {
        skill: { minVcpu: 4 },
        agentProfile: { minMemoryGb: 12 },
        project: { minDiskGb: 0, exclusiveNode: false },
      },
      {
        taskId: 'task-1',
        skillId: 'skill-1',
        agentProfileId: 'profile-1',
        projectId: 'project-1',
        userId: 'user-1',
      }
    );

    const read = readPersistedTaskResourcePlan({
      taskId: 'task-1',
      projectId: 'project-1',
      userId: 'user-1',
      resourceRequirementsJson: '{"minVcpu":4}',
      resourceRequirementsSource: null,
      resolvedReservationJson: JSON.stringify(oldReservation),
    });

    expect(read.source).toBe('reservation-provenance');
    expect(read.layers).toEqual({
      skill: { minVcpu: 4 },
      agentProfile: { minMemoryGb: 12 },
      project: { minDiskGb: 0, exclusiveNode: false },
    });
    expect(read.resolvedReservation?.fieldProvenance?.minVcpu?.source).toBe('skill');
  });

  it('requires legacy first-layer JSON to name its source when no reservation provenance exists', () => {
    expect(() =>
      readPersistedTaskResourcePlan({
        taskId: 'task-1',
        projectId: 'project-1',
        userId: 'user-1',
        resourceRequirementsJson: '{"minVcpu":4}',
      })
    ).toThrow(/ambiguous without resourceRequirementsSource/);
  });
});
