import { describe, expect, it } from 'vitest';

import { getModelGroupsForAgent, getModelsForAgent, isKnownModel } from '../../src/model-catalog';

const OPENCODE_CONSUMERS = ['opencode'] as const;

const EXPECTED_OPENCODE_MODELS = [
  'opencode/gpt-6.3-astra',
  'opencode/muse-ember-1.1-free',
  'opencode-go/muse-ember-1.1',
  'opencode/hy4-flash-free',
  'opencode/gemini-4-hydrogen',
  'opencode/gemini-4-neon',
  'opencode/gpt-6.2-astra',
  'opencode/gpt-6.2-sol',
  'opencode/gemini-4-carbon',
  'opencode/claude-fable-5-2',
  'opencode/muse-ember-1.0',
  'opencode-go/hy4-flash',
  'opencode-go/qwen4-max',
  'opencode-go/longcat-2.5',

  'opencode/claude-fable-5-1',
  'opencode/claude-fable-5',
  'opencode/claude-opus-5-5',
  'opencode/claude-opus-5',
  'opencode/claude-sonnet-5',
  'opencode/claude-sonnet-5-5',
  'opencode/claude-haiku-5-5',
  'opencode/iceman-free',
  'opencode-go/hy4',
  'opencode/muse-wonder-1.0',
  'opencode/flint-v1.1-free',
  'opencode-go/iceman-contributor-free',
  'opencode-go/minimax-m3.1-flash',
  'opencode/deepseek-v4.1-flash-free',
  'opencode/mistral-large-4',
  'opencode/gemini-3.8-flash',
  'opencode/gemini-3.7-flash',
  'opencode/gemini-3.6-flash',
  'opencode/gpt-6-astra',
  'opencode/gpt-6.1-sol',
  'opencode/gpt-6-sol',
  'opencode/gpt-6-luna',
  'opencode/gpt-5.6-sol',
  'opencode/grok-4.7',
  'opencode/kimi-k3',
  'opencode/minimax-m3',
  'opencode/muse-spark-1.3',
  'opencode/gemini-4-argon',
  'opencode-go/gemini-4-argon',
  'opencode-go/glm-5.3',
  'opencode-go/gpt-6-luna',
  'opencode-go/grok-4.7',
  'opencode-go/gpt-5.6-luna',
  'opencode-go/kimi-k3',
  'opencode-go/qwen3.8-max',
  'opencode-go/claude-haiku-5-5',
  'opencode-go/kimi-k3.1-pro',
  'opencode-go/step-5',
] as const;

const EXPECTED_GROUP_LABELS = ['OpenCode', 'OpenCode Go'] as const;

describe('OpenCode model catalog entries', () => {
  it('keys suggested OpenCode models as provider-qualified IDs', () => {
    for (const agentType of OPENCODE_CONSUMERS) {
      const models = getModelsForAgent(agentType);

      for (const modelId of EXPECTED_OPENCODE_MODELS) {
        expect(
          models.some((model) => model.id === modelId),
          `${agentType} is missing ${modelId}`
        ).toBe(true);
        expect(isKnownModel(agentType, modelId), `${agentType} should know ${modelId}`).toBe(true);
      }
    }
  });

  it('keeps changed Models.dev display names in sync', () => {
    const namesById = new Map(getModelsForAgent('opencode').map((model) => [model.id, model.name]));

    expect(namesById.get('opencode/hy4-flash-free')).toBe('Hy4.1 flash Free');
    expect(namesById.get('opencode/gemini-4-hydrogen')).toBe('Gemini 4 Hydrogen');
    expect(namesById.get('opencode/gemini-4-carbon')).toBe('Gemini 4 Carbon');
    expect(namesById.get('opencode/claude-fable-5-2')).toBe('Claude Fable 5.2');
    expect(namesById.get('opencode/muse-ember-1.0')).toBe('Muse Ember 1.0');
    expect(namesById.get('opencode-go/hy4-flash')).toBe('Hy4.1 flash');
    expect(namesById.get('opencode-go/qwen4-max')).toBe('Qwen4 Max');
    expect(namesById.get('opencode-go/longcat-2.5')).toBe('LongCat-2.5');
    expect(namesById.get('opencode/deepseek-v4.1-flash')).toBe('DeepSeek V4.1 Flash 1214');
    expect(namesById.get('opencode-go/deepseek-v4.1-flash')).toBe('DeepSeek V4.1 Flash 1214');
    expect(namesById.get('opencode/muse-wonder-1.0')).toBe('Muse Wonder');
    expect(namesById.get('opencode/flint-v1.1-free')).toBe('Flint 1.1 Free');
    expect(namesById.get('opencode-go/iceman-contributor-free')).toBe('Iceman Contributor Free');
    expect(namesById.get('opencode-go/minimax-m3.1-flash')).toBe('MiniMax M3.1 Flash');
    expect(namesById.get('opencode-go/gemini-4-argon')).toBe('Gemini 4 Argon');
    expect(namesById.has('opencode/deepseek-v4-flash')).toBe(false);
    expect(namesById.get('opencode/iceman-free')).toBe('Iceman Free');
    expect(namesById.has('opencode/crouton-alpha-free')).toBe(false);
    expect(namesById.get('opencode-go/hy4')).toBe('Hy4');
    expect(namesById.has('opencode-go/crouton-alpha-free')).toBe(false);
    expect(namesById.get('opencode/claude-sonnet-5-5')).toBe('Claude Sonnet 5.5');
    expect(namesById.get('opencode/claude-haiku-5-5')).toBe('Claude Haiku 5.5');
    expect(namesById.get('opencode/gpt-6-astra')).toBe('GPT-6 Astra');
    expect(namesById.get('opencode/gpt-6.1-sol')).toBe('GPT-6.1 Sol');
    expect(namesById.get('opencode/gpt-5.6-sol')).toBe('GPT-5.6 Sol');
    expect(namesById.get('opencode/grok-4.7')).toBe('Grok 4.7');
    expect(namesById.get('opencode/gemini-4-argon')).toBe('Gemini 4 Argon');
    expect(namesById.get('opencode-go/step-5')).toBe('Step 5');
    expect(namesById.get('opencode-go/deepseek-v4-pro')).toBe('DeepSeek V4 Pro');
    expect(namesById.get('opencode-go/gpt-6-luna')).toBe('GPT-6 Luna');
    expect(namesById.has('opencode-go/gpt-6.1-sol')).toBe(false);
    expect(namesById.get('opencode-go/gpt-5.6-luna')).toBe('GPT-5.6 Luna');
    expect(namesById.has('opencode-go/hy3')).toBe(false);
    expect(namesById.get('opencode-go/kimi-k3')).toBe('Kimi K3');
    expect(namesById.get('opencode-go/kimi-k3.1-pro')).toBe('Kimi K3.1 Pro');
  });

  it('keeps OpenCode groups discoverable by provider label', () => {
    for (const agentType of OPENCODE_CONSUMERS) {
      const labels = getModelGroupsForAgent(agentType).map((group) => group.label);

      for (const label of EXPECTED_GROUP_LABELS) {
        expect(labels).toContain(label);
      }
    }
  });

  it('uses valid model definition fields consistent with catalog conventions', () => {
    for (const agentType of OPENCODE_CONSUMERS) {
      for (const group of getModelGroupsForAgent(agentType)) {
        expect(group.label.trim()).toBe(group.label);
        expect(group.label.length).toBeGreaterThan(0);
        expect(group.models.length).toBeGreaterThan(0);

        for (const model of group.models) {
          expect(model.id).toMatch(/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/);
          expect(model.name.trim()).toBe(model.name);
          expect(model.name.length).toBeGreaterThan(0);
          expect(model.group).toBe(group.label);
        }
      }
    }
  });

  it('excludes inactive Models.dev records from the static fallback', () => {
    for (const inactiveModelId of [
      'opencode/tidepool-alpha-free',
      'opencode-go/muse-ember-1.1-free',
      'opencode-go/muse-spark-1.2-contributor',
      'opencode-go/muse-spark-1.3-contributor',
      'opencode/claude-sonnet-4-5',
      'opencode/flint-40b-free',
      'opencode/tinsel-alpha-free',
      'opencode/seaglass-alpha-free',
      'opencode/longcat-2.5-free',
      'opencode/minimax-m3.1-flash-free',
      'opencode/inkling-2-small-free',
      'opencode/glm-5.3-flash-free',
      'opencode-go/glm-5.2',
      'opencode-go/longcat-2.5-free',
      'opencode-go/longcat-2.0',
      'opencode/glm-5',
      'opencode/glm-5.1',
      'opencode/glm-5.2',
      'opencode/gemini-3-flash',
      'opencode/gemini-3.1-pro',
      'opencode/nemotron-3-ultra-free',
      'opencode/deepseek-v4-flash',
      'opencode/longcat-2.5-preview-free',
      'opencode/deepseek-v4-flash-vision-exp',
      'opencode/space-bunny-free',
      'opencode/claude-sonnet-4',
      'opencode-go/longcat-2.5-preview-free',
      'opencode-go/space-bunny',
      'opencode-go/gemini-4-argon-contributor',
      'opencode/claude-opus-4-1',
      'opencode/fledge-alpha-free',
      'opencode/deepseek-v4-flash-free',
      'opencode/laguna-s-2.1-free',
      'opencode/ling-3.0-flash-free',
      'opencode/ling-3.0-tiny-free',
      'opencode/longcat-2.0-free',
      'opencode/north-mini-code-free',
      'opencode/x-preview-f-free',
      'opencode-go/ox-alpha-free',
      'opencode-go/space-bunny-free',
      'opencode/qwen3.7-plus',
    ]) {
      expect(
        isKnownModel('opencode', inactiveModelId),
        inactiveModelId + ' should be inactive'
      ).toBe(false);
    }
  });

  it('does not duplicate model IDs within each OpenCode consumer catalog', () => {
    for (const agentType of OPENCODE_CONSUMERS) {
      const ids = getModelsForAgent(agentType).map((model) => model.id);
      expect(new Set(ids).size, `${agentType} has duplicate model ids`).toBe(ids.length);
    }
  });
});
