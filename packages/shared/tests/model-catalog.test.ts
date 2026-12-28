import { describe, expect, it } from 'vitest';

import { AGENT_TYPE_VALUES } from '../src/agents';
import { PLATFORM_AI_MODELS } from '../src/constants/ai-services';
import { getModelGroupsForAgent, getModelsForAgent, isKnownModel } from '../src/model-catalog';

const CLAUDE_CODE_1M_SELECTOR_SUFFIX = '[1m]';

function isClaudeCode1mSelector(modelId: string): boolean {
  return modelId.endsWith(CLAUDE_CODE_1M_SELECTOR_SUFFIX);
}

function toClaudeCodeBaseModelId(modelId: string): string {
  return modelId.endsWith(CLAUDE_CODE_1M_SELECTOR_SUFFIX)
    ? modelId.slice(0, -CLAUDE_CODE_1M_SELECTOR_SUFFIX.length)
    : modelId;
}

describe('model-catalog', () => {
  it('covers every supported agent with models, leaving Amp model selection to its harness', () => {
    for (const agentType of AGENT_TYPE_VALUES) {
      const models = getModelsForAgent(agentType);
      if (agentType === 'amp') {
        expect(models).toEqual([]);
      } else {
        expect(models.length, agentType).toBeGreaterThan(0);
        expect(new Set(models.map((model) => model.id)).size, agentType).toBe(models.length);
      }
    }
  });

  describe('getModelGroupsForAgent', () => {
    it('returns grouped models for claude-code', () => {
      const groups = getModelGroupsForAgent('claude-code');
      expect(groups.length).toBeGreaterThanOrEqual(2);
      expect(groups[0]!.label).toContain('Claude');
      expect(groups[0]!.models.length).toBeGreaterThanOrEqual(1);
    });

    it('returns grouped models for openai-codex', () => {
      const groups = getModelGroupsForAgent('openai-codex');
      expect(groups.length).toBeGreaterThanOrEqual(2);
      const latestModels = groups[0]?.models.map((model) => model.id) ?? [];
      expect(latestModels).toEqual([
        'gpt-6.3-astra',
        'gpt-6.2-astra',
        'gpt-6.2-sol',
        'gpt-6-astra',
        'gpt-6.1-sol',
        'gpt-6.1-terra',
        'gpt-6-sol',
        'gpt-6-luna',
      ]);
      expect(groups[1]?.models.map((model) => model.id)).toEqual([
        'gpt-5.6-sol',
        'gpt-5.6-terra',
        'gpt-5.6-luna',
      ]);

      const namesById = new Map(
        groups.flatMap((group) => group.models).map((model) => [model.id, model.name])
      );
      expect(
        groups
          .find((group) => group.label === 'GPT-5.5 / 5.2 (Legacy)')
          ?.models.map((model) => model.id)
      ).toEqual(['gpt-5.5', 'gpt-5.2']);
      expect(
        groups
          .find((group) => group.label === 'GPT-5.4 (Legacy; API key only)')
          ?.models.map((model) => model.id)
      ).toEqual(['gpt-5.4', 'gpt-5.4-mini']);
      expect(namesById.get('gpt-5.4')).toContain('API key only');
      expect(namesById.get('gpt-5.5')).toBe('GPT-5.5 (API key only)');
      expect(namesById.get('gpt-5.2')).toContain('Deprecated for ChatGPT sign-in');
      expect(namesById.get('gpt-5.4-mini')).toContain('API key only');
      expect(namesById.get('gpt-5.6-sol')).toContain('Legacy; API key or eligible workspace only');
      expect(namesById.get('gpt-5.6-terra')).toContain(
        'Legacy; API key or eligible workspace only'
      );
      // The coordinated CLI/adapter upgrade also supports GPT-6.2.
      expect(namesById.has('gpt-6.2-astra')).toBe(true);
      expect(namesById.has('gpt-6.2-sol')).toBe(true);
      expect(namesById.has('gpt-5.4-pro')).toBe(false);
      expect(namesById.has('gpt-5.4-nano')).toBe(false);
      expect(namesById.has('gpt-5.3-codex')).toBe(false);
      expect(namesById.has('gpt-5.2-codex')).toBe(false);
      expect(namesById.has('gpt-5.1-codex-max')).toBe(false);
      expect(namesById.has('gpt-5.1-codex-mini')).toBe(false);
      expect(namesById.has('o4-mini')).toBe(false);
    });

    it('returns grouped models for mistral-vibe', () => {
      const groups = getModelGroupsForAgent('mistral-vibe');
      expect(groups.length).toBeGreaterThanOrEqual(2);
      const allModels = groups.flatMap((g) => g.models);
      expect(allModels.map((model) => model.id)).toEqual(
        expect.arrayContaining([
          'deepseek-v4-1-flash-1017',
          'mistral-medium-latest',
          'zai-glm-5-4',
          'zai-glm-5-3',
          'zai-glm-5-3-flash',
          'mistral-large-4-0',
          'mistral-small-latest',
          'mistral-large-latest',
          'codestral-latest',
          'ministral-14b-latest',
          'ministral-8b-latest',
          'ministral-3b-latest',
        ])
      );
      expect(allModels.find((model) => model.id === 'mistral-large-latest')?.name).toBe(
        'Mistral Large (latest)'
      );
      expect(allModels.find((model) => model.id === 'deepseek-v4-1-flash-1017')).toMatchObject({
        name: 'DeepSeek V4.1 Flash 1017 (Preview)',
        group: 'Frontier (Latest)',
      });
      expect(allModels.find((model) => model.id === 'codestral-latest')).toMatchObject({
        name: 'Codestral (Deprecated; retires 2026-12-31)',
        group: 'Legacy (Deprecated)',
      });
      expect(isKnownModel('mistral-vibe', 'zai-glm-5-2')).toBe(false);
      expect(allModels.find((model) => model.id === 'mistral-medium-latest')).toMatchObject({
        name: 'Mistral Medium 3.5 (Deprecated; retires 2027-04-30)',
        group: 'Legacy (Deprecated)',
      });
      expect(allModels.some((model) => model.id === 'mistral-medium-3-5')).toBe(false);
      expect(allModels.some((model) => model.id === 'codestral-2508')).toBe(false);
      expect(allModels.some((model) => model.id === 'mistral-medium-3-5-2604')).toBe(false);
      expect(allModels.some((model) => model.id === 'devstral-2-2512')).toBe(false);
      expect(allModels.some((model) => model.id === 'mistral-medium-2508')).toBe(false);
      expect(allModels.some((model) => model.id === 'magistral-medium-1-2-2509')).toBe(false);
      expect(allModels.some((model) => model.id.startsWith('ministral-3-'))).toBe(false);
    });

    it('does not advertise new native models before pinned-harness verification', () => {
      // December 21 live probes: Vibe rejected the new model config; Gemini's
      // prepaid account could not complete its prompt. See the compatibility task.
      expect(isKnownModel('google-gemini', 'gemini-helium')).toBe(false);
      expect(isKnownModel('mistral-vibe', 'mistral-5-0-flash')).toBe(false);
      expect(isKnownModel('mistral-vibe', 'mistral-5-0-nano')).toBe(false);
    });

    it('returns grouped models for google-gemini', () => {
      const groups = getModelGroupsForAgent('google-gemini');
      expect(groups.length).toBeGreaterThanOrEqual(1);
      const allModels = groups.flatMap((g) => g.models);
      expect(groups[0]?.models).toEqual([
        { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', group: 'Gemini 4 (Latest)' },
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon', group: 'Gemini 4 (Latest)' },
        { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', group: 'Gemini 4 (Latest)' },
        {
          id: 'gemini-4-argon',
          name: 'Gemini 4 Argon (Deprecated; routes to Carbon 2026-12-15)',
          group: 'Gemini 4 (Latest)',
        },
      ]);
      expect(allModels.some((m) => m.id === 'gemini-3.8-flash')).toBe(true);
      expect(allModels.some((m) => m.id === 'gemini-3.7-flash')).toBe(true);
      expect(allModels.find((m) => m.id === 'gemini-3.7-flash')?.name).toBe(
        'Gemini 3.7 Flash (Deprecated; routes to 3.8)'
      );
      expect(allModels.some((m) => m.id === 'gemini-2.5-pro')).toBe(true);
      expect(allModels.some((m) => m.id === 'gemini-3.6-flash')).toBe(true);
      expect(allModels.find((m) => m.id === 'gemini-3.5-flash')?.name).toBe(
        'Gemini 3.5 Flash (Legacy; routes to 3.6)'
      );
      expect(allModels.some((m) => m.id === 'gemini-3.5-flash-lite')).toBe(true);
      expect(allModels.some((m) => m.id === 'gemini-2.5-flash-lite')).toBe(true);
      expect(allModels.some((m) => m.id === 'gemini-3.1-pro-preview')).toBe(true);
      expect(allModels.some((m) => m.id === 'gemini-3-flash-preview')).toBe(true);
      expect(allModels.some((m) => m.id === 'gemini-3.1-flash-lite')).toBe(true);
      expect(allModels.some((m) => m.id === 'gemini-3.1-pro')).toBe(false);
      expect(allModels.some((m) => m.id === 'gemini-2.0-flash')).toBe(false);

      const currentGroup = groups.find(
        (group) => group.label === 'Gemini 2.5 (Legacy; existing users)'
      );
      expect(currentGroup?.models.map((model) => model.name)).toEqual([
        'Gemini 2.5 Pro (Deprecated; routes to 3.8)',
        'Gemini 2.5 Flash (Deprecated; routes to 3.5 Flash-Lite)',
        'Gemini 2.5 Flash-Lite',
      ]);
      expect(allModels.find((model) => model.id === 'gemini-3.1-flash-lite')?.name).toBe(
        'Gemini 3.1 Flash-Lite'
      );
    });

    it('returns the Gemini models Antigravity offers with API key auth', () => {
      expect(getModelsForAgent('google-antigravity').map((model) => model.id)).toEqual([
        'gemini-3.8-flash',
        'gemini-3.7-flash',
        'gemini-3.6-flash',
        'gemini-3.5-flash',
        'gemini-3.1-pro',
      ]);
    });

    it('removes retired Sonnet 4.5 and labels the upcoming Opus 4.5 retirement', () => {
      expect(isKnownModel('claude-code', 'claude-sonnet-4-5-20250929')).toBe(false);
      expect(
        getModelsForAgent('claude-code').find((m) => m.id === 'claude-opus-4-5-20251101')?.name
      ).toBe('Claude Opus 4.5 (Deprecated; retires 2027-01-22)');
    });

    it('returns empty array for unknown agent type', () => {
      expect(getModelGroupsForAgent('nonexistent')).toEqual([]);
    });

    it('returns grouped models for opencode', () => {
      const groups = getModelGroupsForAgent('opencode');
      expect(groups.length).toBeGreaterThanOrEqual(2);
      const allModels = groups.flatMap((g) => g.models);
      expect(allModels).toHaveLength(130);
      for (const [id, name] of [
        ['opencode/gemini-helium', 'Gemini Helium'],
        ['opencode/claude-sonnet-5-6', 'Claude Sonnet 5.6'],
        ['opencode/claude-opus-5-6', 'Claude Opus 5.6'],
        ['opencode/subq-savant-1.5', 'SubQ Savant 1.5'],
        ['opencode-go/subq-savant-1.5', 'SubQ Savant 1.5'],
        ['opencode-go/kimi-k3.2-flash', 'Kimi K3.2 Flash'],
        ['opencode/hy4-flash-free', 'Hy4.1 flash Free'],
        ['opencode/muse-ember-1.1', 'Muse Ember 1.1'],
        ['opencode/deepseek-v4.1-flash-fast', 'DeepSeek V4.1 Flash 1214 Fast'],
        ['opencode/minimax-m3.1-flash', 'MiniMax M3.1 Flash'],
        ['opencode/nemotron-3.5-super-vl', 'Nemotron 3.5 Super VL'],
        ['opencode/glm-5.3-fast', 'GLM-5.3 Fast'],
        ['opencode/kimi-k3.1-pro-fast', 'Kimi K3.1 Pro Fast'],
        ['opencode/hy4', 'Hy4'],
        ['opencode/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash 1214'],
        ['opencode/deepseek-v4.1-flash-free', 'DeepSeek V4.1 Flash 1214 Free'],
        ['opencode-go/muse-ember-1.1', 'Muse Ember 1.1'],
        ['opencode-go/deepseek-v4.1-flash-fast', 'DeepSeek V4.1 Flash 1214 Fast'],
        ['opencode-go/glm-5.3-fast', 'GLM-5.3 Fast'],
        ['opencode-go/kimi-k3.1-pro-fast', 'Kimi K3.1 Pro Fast'],
        ['opencode-go/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash 1214'],
        ['opencode/gemini-4-neon', 'Gemini 4 Neon'],
        ['opencode/gpt-6.3-astra', 'GPT-6.3 Astra'],
        ['opencode/muse-ember-1.1-free', 'Muse Ember 1.1 Free'],
        ['opencode/deepseek-v4.1-flash-ultra-fast', 'DeepSeek V4.1 Flash 1214 Ultra Fast'],
        ['opencode/flint-v1.1-free', 'Flint 1.1 Free'],
        ['opencode/amazon-ergo-1.0', 'Amazon Ergo 1.0'],
        ['opencode/qwen3.8-omni-flash', 'Qwen3.8 Omni Flash'],
        ['opencode/gpt-6.2-astra', 'GPT-6.2 Astra'],
        ['opencode/gpt-6.2-sol', 'GPT-6.2 Sol'],
        ['opencode/subq-savant-1.4', 'SubQ Savant 1.4'],
        ['opencode/kimi-k3.1-pro', 'Kimi K3.1 Pro'],
        ['opencode-go/step-5', 'Step 5'],
        ['opencode-go/hy4-flash', 'Hy4.1 flash'],
        ['opencode-go/subq-savant-1.4', 'SubQ Savant 1.4'],
        ['opencode-go/glm-5.4', 'GLM-5.4'],
        ['opencode-go/beam-contributor', 'Beam Contributor'],
        ['opencode-go/minimax-m4', 'MiniMax M4'],
        ['opencode-go/longcat-2.5', 'LongCat-2.5'],
      ]) {
        expect(allModels.find((model) => model.id === id)?.name, id).toBe(name);
      }
      for (const id of [
        'opencode/subq-savant-1.4-free',
        'opencode-go/subq-savant-1.4-free',
        'opencode/tidepool-alpha-free',
        'opencode-go/muse-ember-1.1-free',
        'opencode-go/muse-spark-1.2-contributor',
        'opencode-go/muse-spark-1.3-contributor',
        'opencode/claude-sonnet-4-5',
        'opencode/flint-40b-free',
        'opencode/tinsel-alpha-free',
        'opencode/seaglass-alpha-free',
        'opencode/qwen4-max-free',
        'opencode/beam-free',
        'opencode/kimi-k2.6',
        'opencode/kimi-k2.5',
        'opencode/kimi-k2.7-code',
        'opencode-go/hy4-flash-free',
        'opencode-go/mimo-v2.5',
        'opencode-go/beam-free',
        'opencode-go/step-5-preview',
        'opencode-go/mimo-v2.5-pro',
        'opencode-go/hy3',
        'opencode-go/hy4-preview',
        'opencode-go/kimi-k2.7-code',
        'opencode/longcat-2.5-free',
        'opencode/minimax-m3.1-flash-free',
        'opencode/glm-5',
        'opencode/gemini-3-flash',
        'opencode/glm-5.1',
        'opencode/gemini-3.1-pro',
        'opencode/inkling-2-small-free',
        'opencode-go/longcat-2.5-free',
        'opencode-go/longcat-2.0',
      ]) {
        expect(
          allModels.some((model) => model.id === id),
          id
        ).toBe(false);
      }
      expect(groups.map((g) => g.label)).toEqual(
        expect.arrayContaining(['OpenCode', 'OpenCode Go'])
      );
      expect(allModels.some((m) => m.id === 'opencode/claude-sonnet-4-6')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode/gpt-6-astra')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode/gpt-6.1-sol')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode/gpt-6-sol')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode/gemini-3.8-flash')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode/gemini-3.7-flash')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode/grok-4.7')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode/muse-spark-1.3')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode/gemini-4-argon')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode/deepseek-v4.1-flash-free')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode/fledge-alpha-free')).toBe(false);
      expect(allModels.some((m) => m.id === 'opencode/beam-free')).toBe(false);
      expect(allModels.some((m) => m.id === 'opencode/claude-haiku-5-5')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode-go/claude-haiku-5-5')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode-go/kimi-k3.1-pro')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode-go/space-bunny-free')).toBe(false);
      expect(allModels.some((m) => m.id === 'opencode/glm-5.3-flash-free')).toBe(false);
      expect(allModels.some((m) => m.id === 'opencode/longcat-2.5-preview-free')).toBe(false);
      expect(allModels.some((m) => m.id === 'opencode/qwen3.8-max')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode/muse-spark-1.2-contributor-free')).toBe(
        false
      );
      expect(allModels.some((m) => m.id === 'opencode/x-preview-f-free')).toBe(false);
      expect(allModels.some((m) => m.id === 'opencode/ling-3.0-tiny-free')).toBe(false);
      expect(allModels.some((m) => m.id === 'opencode-go/glm-5.2')).toBe(false);
      expect(allModels.some((m) => m.id === 'opencode-go/glm-5.3')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode-go/gpt-6-luna')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode-go/grok-4.7')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode-go/longcat-2.5-preview-free')).toBe(false);
      expect(allModels.some((m) => m.id === 'opencode-go/qwen3.7-max')).toBe(false);
      expect(allModels.some((m) => m.id === 'opencode-go/kimi-k2.6')).toBe(false);
      expect(allModels.some((m) => m.id === 'opencode-go/glm-5.1')).toBe(false);
      expect(allModels.some((m) => m.id === 'opencode-go/qwen3.6-plus')).toBe(false);
      expect(allModels.some((m) => m.id === 'opencode-go/gemini-4-argon')).toBe(true);
      expect(allModels.some((m) => m.id === 'opencode-go/muse-spark-1.3-contributor')).toBe(false);
      expect(allModels.some((m) => m.id === 'opencode-go/ox-alpha-free')).toBe(false);
    });
  });

  describe('getModelsForAgent', () => {
    it('returns flat list of models for claude-code', () => {
      const models = getModelsForAgent('claude-code');
      expect(models.length).toBeGreaterThanOrEqual(14);
      expect(models.some((m) => m.id === 'claude-fable-5-2')).toBe(true);
      expect(models.some((m) => m.id === 'claude-fable-5-1')).toBe(true);
      expect(models.some((m) => m.id === 'claude-fable-5')).toBe(true);
      expect(models.some((m) => m.id === 'claude-opus-5-6')).toBe(true);
      expect(models.some((m) => m.id === 'claude-sonnet-5-6')).toBe(true);
      expect(models.some((m) => m.id === 'claude-opus-5-5')).toBe(true);
      expect(models.some((m) => m.id === 'claude-sonnet-5-5')).toBe(true);
      expect(models.some((m) => m.id === 'claude-haiku-5-5')).toBe(true);
      expect(models.some((m) => m.id === 'claude-opus-5')).toBe(true);
      expect(models.some((m) => m.id === 'claude-sonnet-5')).toBe(true);
      expect(models.some((m) => m.id === 'claude-opus-4-8')).toBe(true);
      expect(models.some((m) => m.id === 'claude-opus-4-7')).toBe(true);
      expect(models.some((m) => m.id === 'claude-opus-4-1-20250805')).toBe(false);
      expect(models.some((m) => m.id === 'claude-sonnet-4-6')).toBe(true);
      expect(models.some((m) => m.id === 'claude-sonnet-4-20250514')).toBe(false);
    });

    it('lists the current Claude Code 1M context choices', () => {
      const models = getModelsForAgent('claude-code');
      const namesById = new Map(models.map((model) => [model.id, model.name]));

      const expectedOneMillionContextModels = [
        'claude-fable-5-2',
        'claude-fable-5-1',
        'claude-fable-5',
        'claude-opus-5-6',
        'claude-opus-5-5',
        'claude-opus-5',
        'claude-sonnet-5-6',
        'claude-sonnet-5-5',
        'claude-sonnet-5',
        'claude-haiku-5-5',
        'claude-opus-4-6[1m]',
        'claude-sonnet-4-6[1m]',
      ];

      expect(models.map((model) => model.id)).toEqual(
        expect.arrayContaining(expectedOneMillionContextModels)
      );
      // Native 1M models (Claude 5 family) are base IDs — no [1m] selector variants.
      expect(models.some((model) => model.id === 'claude-sonnet-5[1m]')).toBe(false);
      expect(models.some((model) => model.id === 'claude-opus-5-6[1m]')).toBe(false);
      expect(models.some((model) => model.id === 'claude-sonnet-5-6[1m]')).toBe(false);
      expect(models.some((model) => model.id === 'claude-opus-5-5[1m]')).toBe(false);
      expect(models.some((model) => model.id === 'claude-opus-5[1m]')).toBe(false);
      expect(models.some((model) => model.id === 'claude-fable-5-2[1m]')).toBe(false);
      expect(models.some((model) => model.id === 'claude-fable-5-1[1m]')).toBe(false);
      expect(models.some((model) => model.id === 'claude-opus-4-8[1m]')).toBe(false);
      expect(models.some((model) => model.id === 'claude-opus-4-7[1m]')).toBe(false);
      expect(namesById.get('claude-opus-4-8')).toContain('1M context');
      expect(namesById.get('claude-opus-4-7')).toContain('1M context');

      for (const modelId of expectedOneMillionContextModels) {
        expect(
          namesById.get(modelId),
          `${modelId} should be labeled as a 1M context choice`
        ).toContain('1M context');
      }
    });

    it('returns empty array for unknown agent', () => {
      expect(getModelsForAgent('foo')).toEqual([]);
    });
  });

  describe('cross-catalog invariant', () => {
    it('every platform-routed claude-code and openai-codex dropdown model has a PLATFORM_AI_MODELS entry', () => {
      const platformIds = new Set(PLATFORM_AI_MODELS.map((m) => m.id));
      for (const agentType of ['claude-code', 'openai-codex'] as const) {
        const dropdown = getModelsForAgent(agentType);
        for (const model of dropdown) {
          if (agentType === 'claude-code' && isClaudeCode1mSelector(model.id)) {
            continue;
          }

          expect(
            platformIds.has(model.id),
            `${agentType} dropdown model ${model.id} missing from PLATFORM_AI_MODELS`
          ).toBe(true);
        }
      }
    });

    it('keeps Claude Code 1M selector suffixes out of raw platform proxy model IDs', () => {
      const platformIds = new Set(PLATFORM_AI_MODELS.map((m) => m.id));
      const selectorIds = getModelsForAgent('claude-code')
        .map((model) => model.id)
        .filter(isClaudeCode1mSelector);

      expect(selectorIds).toEqual(
        expect.arrayContaining(['claude-opus-4-6[1m]', 'claude-sonnet-4-6[1m]'])
      );

      for (const selectorId of selectorIds) {
        expect(
          platformIds.has(selectorId),
          `${selectorId} should not be accepted by the raw platform proxy`
        ).toBe(false);
        expect(
          platformIds.has(toClaudeCodeBaseModelId(selectorId)),
          `${selectorId} should map back to a known platform base model`
        ).toBe(true);
      }
    });
  });

  describe('isKnownModel', () => {
    it('returns true for a known claude model', () => {
      expect(isKnownModel('claude-code', 'claude-fable-5-2')).toBe(true);
      expect(isKnownModel('claude-code', 'claude-fable-5-1')).toBe(true);
      expect(isKnownModel('claude-code', 'claude-opus-5-6')).toBe(true);
      expect(isKnownModel('claude-code', 'claude-sonnet-5-6')).toBe(true);
      expect(isKnownModel('claude-code', 'claude-opus-5-5')).toBe(true);
      expect(isKnownModel('claude-code', 'claude-sonnet-5-5')).toBe(true);
      expect(isKnownModel('claude-code', 'claude-opus-5')).toBe(true);
      expect(isKnownModel('claude-code', 'claude-opus-4-7')).toBe(true);
    });

    it('returns true for a Claude Code 1M selector variant', () => {
      expect(isKnownModel('claude-code', 'claude-opus-4-6[1m]')).toBe(true);
    });

    it('returns false for a codex model under claude-code', () => {
      expect(isKnownModel('claude-code', 'gpt-5.4')).toBe(false);
    });

    it('returns true for a codex model under openai-codex', () => {
      expect(isKnownModel('openai-codex', 'gpt-6-astra')).toBe(true);
      expect(isKnownModel('openai-codex', 'gpt-6.1-sol')).toBe(true);
      expect(isKnownModel('openai-codex', 'gpt-6.1-terra')).toBe(true);
      expect(isKnownModel('openai-codex', 'gpt-6-sol')).toBe(true);
      expect(isKnownModel('openai-codex', 'gpt-6-luna')).toBe(true);
      expect(isKnownModel('openai-codex', 'gpt-5.6-sol')).toBe(true);
      expect(isKnownModel('openai-codex', 'gpt-5.6-terra')).toBe(true);
      expect(isKnownModel('openai-codex', 'gpt-5.6-luna')).toBe(true);
    });

    it('returns false for a custom/unknown model', () => {
      expect(isKnownModel('claude-code', 'my-custom-model')).toBe(false);
    });
  });
});
