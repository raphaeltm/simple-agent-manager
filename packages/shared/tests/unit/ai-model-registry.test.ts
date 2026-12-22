import { describe, expect, it } from 'vitest';

import {
  DEFAULT_AI_PROXY_ALLOWED_MODELS,
  DEFAULT_AI_PROXY_ANTHROPIC_MODEL,
  DEFAULT_AI_PROXY_MODEL,
  DEFAULT_DEBUG_AGENT_MODEL,
  DEFAULT_PROJECT_BRIEF_MODEL,
  DEFAULT_SANDBOX_MODEL,
  DEFAULT_TASK_TITLE_MODEL,
  DEFAULT_TTS_CLEANUP_MODEL,
  filterModelsForAgentLoop,
  type ModelAllowedScope,
  PLATFORM_AI_MODELS,
  type PlatformAIModel,
  type ToolCallSupport,
} from '../../src/constants/ai-services';
import { DEFAULT_SAM_MODEL } from '../../src/constants/sam';

describe('AI Model Registry', () => {
  describe('registry integrity', () => {
    it('has at least one model per provider', () => {
      const providers = new Set(PLATFORM_AI_MODELS.map((m) => m.provider));
      expect(providers).toContain('workers-ai');
      expect(providers).toContain('anthropic');
      expect(providers).toContain('openai');
    });

    it('has exactly one default model', () => {
      const defaults = PLATFORM_AI_MODELS.filter((m) => m.isDefault);
      expect(defaults).toHaveLength(1);
    });

    it('routes GPT-6.1 Terra with published pricing and Responses-only tools', () => {
      const model = PLATFORM_AI_MODELS.find((entry) => entry.id === 'gpt-6.1-terra');
      expect(model).toMatchObject({
        label: 'GPT-6.1 Terra',
        costPer1kInputTokens: 0.001,
        costPer1kOutputTokens: 0.005,
        contextWindow: 1050000,
        supportsChatCompletionsToolCalls: false,
        intendedRole: 'workspace-agent',
      });
      expect(DEFAULT_AI_PROXY_ALLOWED_MODELS.split(',')).toContain('gpt-6.1-terra');
    });

    it('registers the SAM DeepSeek default with published pricing and tool support', () => {
      expect(DEFAULT_SAM_MODEL).toBe('@cf/deepseek-ai/deepseek-v4.1-flash-1017');
      expect(PLATFORM_AI_MODELS.find((model) => model.id === DEFAULT_SAM_MODEL)).toMatchObject({
        provider: 'workers-ai',
        costPer1kInputTokens: 0.0003,
        costPer1kCachedInputTokens: 0.000006,
        costPer1kOutputTokens: 0.0012,
        contextWindow: 1048576,
        toolCallSupport: 'good',
      });
      expect(DEFAULT_AI_PROXY_ALLOWED_MODELS.split(',')).toContain(DEFAULT_SAM_MODEL);
    });

    it('has unique model IDs', () => {
      const ids = PLATFORM_AI_MODELS.map((m) => m.id);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it('does not expose Cloudflare models deprecated on May 30 2026', () => {
      const deprecatedModels = [
        '@cf/moonshotai/kimi-k2.5',
        '@hf/meta-llama/meta-llama-3-8b-instruct',
        '@cf/meta/llama-3-8b-instruct',
        '@cf/meta/llama-3-8b-instruct-awq',
        '@cf/meta/llama-3.1-8b-instruct',
        '@cf/meta/llama-3.1-8b-instruct-awq',
        '@cf/meta/llama-3.1-70b-instruct',
        '@cf/meta/llama-2-7b-chat-int8',
        '@cf/meta/llama-2-7b-chat-fp16',
        '@cf/mistral/mistral-7b-instruct-v0.1',
        '@hf/google/gemma-7b-it',
        '@cf/google/gemma-3-12b-it',
        '@hf/nousresearch/hermes-2-pro-mistral-7b',
        '@cf/microsoft/phi-2',
        '@cf/defog/sqlcoder-7b-2',
        '@cf/unum/uform-gen2-qwen-500m',
        '@cf/facebook/bart-large-cnn',
        '@hf/mistral/mistral-7b-instruct-v0.2',
      ];
      const activeModelIds = new Set([
        DEFAULT_TASK_TITLE_MODEL,
        DEFAULT_TTS_CLEANUP_MODEL,
        ...DEFAULT_AI_PROXY_ALLOWED_MODELS.split(','),
        ...PLATFORM_AI_MODELS.map((m) => m.id),
      ]);

      for (const deprecatedModel of deprecatedModels) {
        expect(activeModelIds.has(deprecatedModel), deprecatedModel + ' should not be active').toBe(false);
      }
    });

    it('does not expose Cloudflare models retired on November 20 2026', () => {
      // https://developers.cloudflare.com/changelog/post/2026-11-05-planned-model-deprecations/
      // Requests fail with HTTP 410 / error 5028. DEFAULT_DEBUG_AGENT_MODEL stayed on glm-5.2
      // past the date and broke production incident triage (2026-11-22).
      const retiredModels = [
        '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b',
        '@cf/nvidia/nemotron-3-120b-a12b',
        '@cf/deepseek-ai/deepseek-v4-pro-0813',
        '@cf/deepseek-ai/deepseek-v4-flash-0731',
        '@cf/qwen/qwq-32b',
        '@cf/qwen/qwen3-30b-a3b-fp8',
        '@cf/moonshotai/kimi-k2.6',
        '@cf/moonshotai/kimi-k2.7-code',
        '@cf/zai-org/glm-5.2',
        '@cf/zai-org/glm-5.3-flash',
        '@cf/meta-llama/llama-2-7b-chat-hf-lora',
        '@cf/google/gemma-2b-it-lora',
        '@cf/google/gemma-7b-it-lora',
        '@cf/meta/llama-3.1-8b-instruct-fp8',
        '@cf/meta/llama-3.2-1b-instruct',
        '@cf/meta/llama-3.2-3b-instruct',
        '@cf/myshell-ai/melotts',
        '@cf/stabilityai/stable-diffusion-xl-base-1.0',
        '@cf/runwayml/stable-diffusion-v1-5-inpainting',
        '@cf/bytedance/stable-diffusion-xl-lightning',
        '@cf/lykon/dreamshaper-8-lcm',
        '@cf/openai/whisper-tiny-en',
        '@cf/llava-hf/llava-1.5-7b-hf',
        '@cf/google/embeddinggemma-300m',
      ];
      const activeModelIds = new Set([
        DEFAULT_AI_PROXY_MODEL,
        DEFAULT_DEBUG_AGENT_MODEL,
        DEFAULT_PROJECT_BRIEF_MODEL,
        DEFAULT_SAM_MODEL,
        DEFAULT_TASK_TITLE_MODEL,
        DEFAULT_TTS_CLEANUP_MODEL,
        ...DEFAULT_AI_PROXY_ALLOWED_MODELS.split(','),
        ...PLATFORM_AI_MODELS.map((m) => m.id),
      ]);

      for (const retiredModel of retiredModels) {
        expect(activeModelIds.has(retiredModel), retiredModel + ' should not be active').toBe(false);
      }
    });

    it('marks the AI proxy default as the registry default', () => {
      expect(PLATFORM_AI_MODELS.find((m) => m.isDefault)?.id).toBe(DEFAULT_AI_PROXY_MODEL);
    });

    it('registers the task title default model', () => {
      expect(PLATFORM_AI_MODELS.some((model) => model.id === DEFAULT_TASK_TITLE_MODEL)).toBe(true);
    });

    it('does not expose Anthropic models retired upstream', () => {
      // Retired per https://platform.claude.com/docs/en/about-claude/model-deprecations
      // (requests to these fail with 404). Add newly retired IDs here when pruning
      // the catalog — combined with the defaults test below, this catches any
      // DEFAULT_* constant left pointing at a dead model.
      // Post-mortem: DEFAULT_SAM_MODEL pointed at claude-sonnet-4-20250514 for ~6
      // weeks after its 2026-06-15 retirement.
      const retiredAnthropicModels = [
        'claude-sonnet-4-5-20250929',
        'claude-sonnet-4-5',
        'claude-sonnet-4-20250514',
        'claude-opus-4-20250514',
        'claude-opus-4-1-20250805',
        'claude-3-7-sonnet-20250219',
        'claude-3-5-haiku-20241022',
        'claude-3-haiku-20240307',
      ];
      const activeModelIds = new Set([
        DEFAULT_AI_PROXY_ANTHROPIC_MODEL,
        DEFAULT_DEBUG_AGENT_MODEL,
        DEFAULT_SAM_MODEL,
        ...DEFAULT_AI_PROXY_ALLOWED_MODELS.split(','),
        ...PLATFORM_AI_MODELS.map((m) => m.id),
      ]);

      for (const retiredModel of retiredAnthropicModels) {
        expect(activeModelIds.has(retiredModel), retiredModel + ' should not be active').toBe(false);
      }
    });

    it('registers every cross-file default model in PLATFORM_AI_MODELS', () => {
      const platformIds = new Set(PLATFORM_AI_MODELS.map((m) => m.id));
      const defaults: Record<string, string> = {
        DEFAULT_AI_PROXY_MODEL,
        DEFAULT_AI_PROXY_ANTHROPIC_MODEL,
        DEFAULT_SAM_MODEL,
        DEFAULT_PROJECT_BRIEF_MODEL,
        DEFAULT_DEBUG_AGENT_MODEL,
      };
      for (const [name, modelId] of Object.entries(defaults)) {
        expect(platformIds.has(modelId), `${name} (${modelId}) missing from PLATFORM_AI_MODELS`).toBe(
          true
        );
      }
    });

    it('all models have non-empty labels', () => {
      for (const model of PLATFORM_AI_MODELS) {
        expect(model.label.length, `Model ${model.id} has empty label`).toBeGreaterThan(0);
      }
    });

    it('all models have valid context window sizes', () => {
      for (const model of PLATFORM_AI_MODELS) {
        expect(model.contextWindow, `Model ${model.id} has invalid contextWindow`).toBeGreaterThan(0);
        expect(Number.isInteger(model.contextWindow), `Model ${model.id} contextWindow must be integer`).toBe(true);
      }
    });

    it('all models have valid cost values', () => {
      for (const model of PLATFORM_AI_MODELS) {
        expect(model.costPer1kInputTokens, `Model ${model.id} has negative input cost`).toBeGreaterThanOrEqual(0);
        expect(model.costPer1kOutputTokens, `Model ${model.id} has negative output cost`).toBeGreaterThanOrEqual(0);
      }
    });

    it('low-cost models are Workers AI models with Cloudflare billing metadata', () => {
      const lowCostModels = PLATFORM_AI_MODELS.filter((m) => m.tier === 'low-cost');
      expect(lowCostModels.length).toBeGreaterThan(0);

      for (const model of lowCostModels) {
        expect(model.provider, `Low-cost model ${model.id} should route through Workers AI`).toBe('workers-ai');
        expect(model.costPer1kInputTokens, `Low-cost model ${model.id} should have input cost metadata`).toBeGreaterThan(0);
        expect(model.costPer1kOutputTokens, `Low-cost model ${model.id} should have output cost metadata`).toBeGreaterThan(0);
      }
    });

    it('all catalog models have non-zero cost metadata', () => {
      for (const model of PLATFORM_AI_MODELS) {
        expect(
          model.costPer1kInputTokens > 0 || model.costPer1kOutputTokens > 0,
          `Model ${model.id} should have non-zero cost metadata`,
        ).toBe(true);
      }
    });

    it('all models have at least one allowed scope', () => {
      for (const model of PLATFORM_AI_MODELS) {
        expect(model.allowedScopes.length, `Model ${model.id} has no allowed scopes`).toBeGreaterThan(0);
      }
    });

    it('all models have a non-empty fallback group', () => {
      for (const model of PLATFORM_AI_MODELS) {
        expect(model.fallbackGroup.length, `Model ${model.id} has empty fallbackGroup`).toBeGreaterThan(0);
      }
    });
  });

  describe('Unified API model IDs', () => {
    it('Anthropic models have unifiedApiModelId with anthropic/ prefix', () => {
      const anthropicModels = PLATFORM_AI_MODELS.filter((m) => m.provider === 'anthropic');
      expect(anthropicModels.length).toBeGreaterThan(0);
      for (const model of anthropicModels) {
        expect(model.unifiedApiModelId, `Anthropic model ${model.id} missing unifiedApiModelId`).not.toBeNull();
        expect(
          model.unifiedApiModelId!.startsWith('anthropic/'),
          `Anthropic model ${model.id} unifiedApiModelId should start with 'anthropic/'`,
        ).toBe(true);
      }
    });

    it('OpenAI models have unifiedApiModelId with openai/ prefix', () => {
      const openaiModels = PLATFORM_AI_MODELS.filter((m) => m.provider === 'openai');
      expect(openaiModels.length).toBeGreaterThan(0);
      for (const model of openaiModels) {
        expect(model.unifiedApiModelId, `OpenAI model ${model.id} missing unifiedApiModelId`).not.toBeNull();
        expect(
          model.unifiedApiModelId!.startsWith('openai/'),
          `OpenAI model ${model.id} unifiedApiModelId should start with 'openai/'`,
        ).toBe(true);
      }
    });

    it('Workers AI models have null unifiedApiModelId (use Workers AI path)', () => {
      const workersModels = PLATFORM_AI_MODELS.filter((m) => m.provider === 'workers-ai');
      expect(workersModels.length).toBeGreaterThan(0);
      for (const model of workersModels) {
        expect(
          model.unifiedApiModelId,
          `Workers AI model ${model.id} should have null unifiedApiModelId`,
        ).toBeNull();
      }
    });

    it('unifiedApiModelId contains the model ID after the provider prefix', () => {
      const unifiedModels = PLATFORM_AI_MODELS.filter((m) => m.unifiedApiModelId !== null);
      for (const model of unifiedModels) {
        const parts = model.unifiedApiModelId!.split('/');
        expect(parts.length, `Model ${model.id} unifiedApiModelId should have exactly one /`).toBe(2);
        expect(parts[1], `Model ${model.id} unifiedApiModelId has empty model part`).toBe(model.id);
      }
    });
  });

  describe('tool-call support tiers', () => {
    const validTiers: ToolCallSupport[] = ['excellent', 'good', 'limited', 'none'];

    it('all models have valid tool-call support values', () => {
      for (const model of PLATFORM_AI_MODELS) {
        expect(
          validTiers.includes(model.toolCallSupport),
          `Model ${model.id} has invalid toolCallSupport: ${model.toolCallSupport}`,
        ).toBe(true);
      }
    });

    it('Anthropic and OpenAI models have excellent tool-call support', () => {
      const externalModels = PLATFORM_AI_MODELS.filter(
        (m) => m.provider === 'anthropic' || m.provider === 'openai',
      );
      for (const model of externalModels) {
        expect(
          model.toolCallSupport,
          `External model ${model.id} should have excellent tool-call support`,
        ).toBe('excellent');
      }
    });

    it('at least one Workers AI model has good tool-call support', () => {
      const workersWithTools = PLATFORM_AI_MODELS.filter(
        (m) => m.provider === 'workers-ai' && (m.toolCallSupport === 'excellent' || m.toolCallSupport === 'good'),
      );
      expect(workersWithTools.length).toBeGreaterThan(0);
    });
  });

  describe('fallback groups', () => {
    it('fallback groups contain models from the same provider', () => {
      const groups = new Map<string, Set<string>>();
      for (const model of PLATFORM_AI_MODELS) {
        if (!groups.has(model.fallbackGroup)) {
          groups.set(model.fallbackGroup, new Set());
        }
        groups.get(model.fallbackGroup)!.add(model.provider);
      }

      for (const [group, providers] of groups) {
        expect(
          providers.size,
          `Fallback group '${group}' contains models from multiple providers: ${[...providers].join(', ')}`,
        ).toBe(1);
      }
    });
  });

  describe('scope constraints', () => {
    const validScopes: ModelAllowedScope[] = ['workspace', 'project', 'top-level'];

    it('all allowedScopes values are valid', () => {
      for (const model of PLATFORM_AI_MODELS) {
        for (const scope of model.allowedScopes) {
          expect(
            validScopes.includes(scope),
            `Model ${model.id} has invalid scope: ${scope}`,
          ).toBe(true);
        }
      }
    });

    it('at least one model is allowed for each scope', () => {
      for (const scope of validScopes) {
        const modelsForScope = PLATFORM_AI_MODELS.filter((m) => m.allowedScopes.includes(scope));
        expect(
          modelsForScope.length,
          `No models allowed for scope '${scope}'`,
        ).toBeGreaterThan(0);
      }
    });

    it('top-level scope models have excellent tool-call support', () => {
      const topLevelModels = PLATFORM_AI_MODELS.filter((m) => m.allowedScopes.includes('top-level'));
      for (const model of topLevelModels) {
        expect(
          model.toolCallSupport,
          `Top-level model ${model.id} should have excellent tool-call support`,
        ).toBe('excellent');
      }
    });
  });

  describe('helper functions', () => {
    it('can look up model by ID', () => {
      const model = PLATFORM_AI_MODELS.find((m) => m.id === 'claude-sonnet-4-6');
      expect(model).toBeDefined();
      expect(model!.provider).toBe('anthropic');
      expect(model!.toolCallSupport).toBe('excellent');
      expect(model!.unifiedApiModelId).toBe('anthropic/claude-sonnet-4-6');
    });

    it.each([
      { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', input: 0.008, output: 0.04 },
      { id: 'claude-fable-5-1', label: 'Claude Fable 5.1', input: 0.01, output: 0.05 },
    ])('registers $label with current Anthropic metadata', ({ id, label, input, output }) => {
      const model = PLATFORM_AI_MODELS.find((m) => m.id === id);

      expect(model).toBeDefined();
      expect(model).toMatchObject({
        label,
        provider: 'anthropic',
        tier: 'premium',
        costPer1kInputTokens: input,
        costPer1kOutputTokens: output,
        contextWindow: 1000000,
        toolCallSupport: 'excellent',
        intendedRole: 'workspace-agent',
        fallbackGroup: 'anthropic-premium',
        unifiedApiModelId: `anthropic/${id}`,
      });
    });

    // Anthropic list prices (platform.claude.com/docs/en/about-claude/pricing, checked 2026-12-21).
    it.each([
      { id: 'claude-opus-5-6', tier: 'premium', input: 0.004, output: 0.02 },
      { id: 'claude-opus-5-5', tier: 'premium', input: 0.004, output: 0.02 },
      { id: 'claude-opus-5', tier: 'premium', input: 0.005, output: 0.025 },
      { id: 'claude-sonnet-5-6', tier: 'standard', input: 0.002, output: 0.01 },
      { id: 'claude-sonnet-5-5', tier: 'standard', input: 0.002, output: 0.01 },
      { id: 'claude-sonnet-5', tier: 'standard', input: 0.002, output: 0.01 },
    ])('prices $id at Anthropic list price', ({ id, tier, input, output }) => {
      expect(PLATFORM_AI_MODELS.find((m) => m.id === id)).toMatchObject({
        provider: 'anthropic',
        tier,
        costPer1kInputTokens: input,
        costPer1kOutputTokens: output,
        contextWindow: 1000000,
        unifiedApiModelId: `anthropic/${id}`,
      });
    });

    it('defaults the Claude Code proxy fallback to the current Sonnet', () => {
      expect(DEFAULT_AI_PROXY_ANTHROPIC_MODEL).toBe('claude-sonnet-5-6');
    });

    it('prices Haiku 5.5 at the short-prompt rate through 100K input tokens', () => {
      expect(PLATFORM_AI_MODELS.find((model) => model.id === 'claude-haiku-5-5')).toMatchObject({
        costPer1kInputTokens: 0.0001,
        costPer1kOutputTokens: 0.0005,
        costPer1kCachedInputTokens: 0.00001,
        longContextPricing: {
          inputTokenThreshold: 100000,
          costPer1kInputTokens: 0.0005,
          costPer1kOutputTokens: 0.0025,
          costPer1kCachedInputTokens: 0.00005,
        },
      });
    });

    it.each([
      ['gpt-6.3-astra', 0.008, 0.04],
      ['gpt-6.2-astra', 0.008, 0.04],
      ['gpt-6.2-sol', 0.002, 0.01],
    ])('registers %s with Responses tool routing and long-context pricing', (id, input, output) => {
      expect(PLATFORM_AI_MODELS.find((model) => model.id === id)).toMatchObject({
        provider: 'openai',
        costPer1kInputTokens: input,
        costPer1kOutputTokens: output,
        costPer1kCachedInputTokens: input / 20,
        contextWindow: 1050000,
        toolCallSupport: 'excellent',
        supportsChatCompletionsToolCalls: false,
        longContextPricing: {
          inputTokenThreshold: 272000,
          costPer1kInputTokens: input * 2,
          costPer1kOutputTokens: output * 1.5,
          costPer1kCachedInputTokens: input / 10,
        },
      });
    });

    // OpenAI model pages, checked 2026-12-22; USD per 1K tokens.
    it.each([
      ['gpt-5.6-luna', 0.0002, 0.0012, 0.00002],
      ['gpt-6-luna', 0.0001, 0.0005, 0.00001],
    ])('prices %s at published input, output and cached-input rates', (id, input, output, cached) => {
      expect(PLATFORM_AI_MODELS.find((model) => model.id === id)).toMatchObject({
        costPer1kInputTokens: input,
        costPer1kOutputTokens: output,
        costPer1kCachedInputTokens: cached,
        longContextPricing: {
          inputTokenThreshold: 272000,
          costPer1kInputTokens: input * 2,
          costPer1kOutputTokens: output * 1.5,
          costPer1kCachedInputTokens: cached * 2,
        },
      });
    });

    it('does not expose OpenAI models retired on December 11 2026', () => {
      const activeIds = new Set(PLATFORM_AI_MODELS.map((model) => model.id));
      for (const id of ['gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5-pro', 'o3', 'o3-pro']) {
        expect(activeIds.has(id), id).toBe(false);
      }
    });

    it('registers GPT-6.1 Sol with current OpenAI metadata', () => {
      const model = PLATFORM_AI_MODELS.find((candidate) => candidate.id === 'gpt-6.1-sol');

      expect(model).toMatchObject({
        label: 'GPT-6.1 Sol',
        provider: 'openai',
        tier: 'premium',
        costPer1kInputTokens: 0.002,
        costPer1kOutputTokens: 0.01,
        contextWindow: 1050000,
        toolCallSupport: 'excellent',
        intendedRole: 'workspace-agent',
        supportsChatCompletionsToolCalls: false,
        fallbackGroup: 'openai-premium',
        unifiedApiModelId: 'openai/gpt-6.1-sol',
      });
    });

    it('can filter models by scope', () => {
      const workspaceModels = PLATFORM_AI_MODELS.filter((m) => m.allowedScopes.includes('workspace'));
      expect(workspaceModels.length).toBe(PLATFORM_AI_MODELS.length); // all models should be workspace-allowed
    });

    it('can find fallback alternatives', () => {
      const sonnet = PLATFORM_AI_MODELS.find((m) => m.id === 'claude-sonnet-4-6')!;
      const sameGroup = PLATFORM_AI_MODELS.filter(
        (m) => m.fallbackGroup === sonnet.fallbackGroup && m.id !== sonnet.id,
      );
      // Sonnet is alone in its group (anthropic-standard) — this is valid
      expect(sameGroup.length).toBeGreaterThanOrEqual(0);
    });
  });

  describe('filterModelsForAgentLoop', () => {
    const mockModels: PlatformAIModel[] = [
      {
        id: 'model-excellent',
        label: 'Excellent Model',
        provider: 'anthropic',
        tier: 'standard',
        costPer1kInputTokens: 0.003,
        costPer1kOutputTokens: 0.015,
        contextWindow: 200000,
        toolCallSupport: 'excellent',
        intendedRole: 'workspace-agent',
        fallbackGroup: 'test',
        allowedScopes: ['workspace', 'project'],
        unifiedApiModelId: 'anthropic/test-model',
      },
      {
        id: 'model-good',
        label: 'Good Model',
        provider: 'workers-ai',
        tier: 'low-cost',
        costPer1kInputTokens: 0.0001,
        costPer1kOutputTokens: 0.0003,
        contextWindow: 32768,
        toolCallSupport: 'good',
        intendedRole: 'workspace-agent',
        fallbackGroup: 'test',
        allowedScopes: ['workspace', 'project'],
        unifiedApiModelId: null,
      },
      {
        id: 'model-limited',
        label: 'Limited Model',
        provider: 'workers-ai',
        tier: 'low-cost',
        costPer1kInputTokens: 0.0001,
        costPer1kOutputTokens: 0.0003,
        contextWindow: 131072,
        toolCallSupport: 'limited',
        intendedRole: 'utility',
        fallbackGroup: 'test',
        allowedScopes: ['workspace'],
        unifiedApiModelId: null,
      },
      {
        id: 'model-none',
        label: 'No Tool Model',
        provider: 'workers-ai',
        tier: 'low-cost',
        costPer1kInputTokens: 0.0001,
        costPer1kOutputTokens: 0.0003,
        contextWindow: 8192,
        toolCallSupport: 'none',
        intendedRole: 'utility',
        fallbackGroup: 'test',
        allowedScopes: ['workspace'],
        unifiedApiModelId: null,
      },
    ];

    it('filters to models with good or better tool-call support by default', () => {
      const result = filterModelsForAgentLoop(mockModels);

      expect(result.map((model) => model.id)).toEqual(['model-excellent', 'model-good']);
    });

    it('filters to excellent only when minSupport is excellent', () => {
      const result = filterModelsForAgentLoop(mockModels, { minSupport: 'excellent' });

      expect(result.map((model) => model.id)).toEqual(['model-excellent']);
    });

    it('includes limited when minSupport is limited', () => {
      const result = filterModelsForAgentLoop(mockModels, { minSupport: 'limited' });

      expect(result.map((model) => model.id)).toEqual([
        'model-excellent',
        'model-good',
        'model-limited',
      ]);
    });

    it('includes all models when minSupport is none', () => {
      const result = filterModelsForAgentLoop(mockModels, { minSupport: 'none' });

      expect(result).toHaveLength(4);
    });

    it('filters by scope when provided', () => {
      const result = filterModelsForAgentLoop(mockModels, { scope: 'project' });

      expect(result.map((model) => model.id)).toEqual(['model-excellent', 'model-good']);
    });

    it('combines scope and minSupport filters', () => {
      const result = filterModelsForAgentLoop(mockModels, {
        scope: 'project',
        minSupport: 'excellent',
      });

      expect(result.map((model) => model.id)).toEqual(['model-excellent']);
    });

    it('returns an empty array when no models match', () => {
      const result = filterModelsForAgentLoop(mockModels, { scope: 'top-level' });

      expect(result).toHaveLength(0);
    });

    it('works with the real platform model registry', () => {
      const agentModels = filterModelsForAgentLoop(PLATFORM_AI_MODELS);

      expect(agentModels.length).toBeGreaterThan(0);
      for (const model of agentModels) {
        expect(['excellent', 'good']).toContain(model.toolCallSupport);
      }
    });

    it('keeps the sandbox default eligible for agent-loop execution', () => {
      const agentModelIds = filterModelsForAgentLoop(PLATFORM_AI_MODELS).map((model) => model.id);

      expect(agentModelIds).toContain(DEFAULT_SANDBOX_MODEL);
    });
  });
});
