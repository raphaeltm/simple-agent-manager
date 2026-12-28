import type { AgentType } from './agents';

// =============================================================================
// Model Catalog — known model IDs per agent type
// =============================================================================

/** A single model definition for the catalog */
export interface ModelDefinition {
  /** The exact model ID string passed to the agent */
  id: string;
  /** Human-readable display name */
  name: string;
  /** Grouping label for UI optgroups */
  group: string;
}

/** Model group with its entries */
export interface ModelGroup {
  label: string;
  models: ModelDefinition[];
}

export type ModelCatalogSource = 'dynamic' | 'cache' | 'static';

export interface ModelCatalogResponse {
  agentType: string;
  groups: ModelGroup[];
  source: ModelCatalogSource;
  updatedAt: string | null;
}

export const OPENCODE_MODELS_DEV_PROVIDER_IDS = ['opencode', 'opencode-go'] as const;
export type OpenCodeModelsDevProviderId = (typeof OPENCODE_MODELS_DEV_PROVIDER_IDS)[number];

function modelGroup(label: string, models: Array<Omit<ModelDefinition, 'group'>>): ModelGroup {
  return {
    label,
    models: models.map((model) => ({ ...model, group: label })),
  };
}

function modelGroupFromTuples(
  label: string,
  entries: Array<readonly [id: string, name: string]>
): ModelGroup {
  return modelGroup(
    label,
    entries.map(([id, name]) => ({ id, name }))
  );
}

// ---------------------------------------------------------------------------
// Claude Code models
// ---------------------------------------------------------------------------

const CLAUDE_MODELS: ModelGroup[] = [
  {
    label: 'Claude 5 (Frontier)',
    models: [
      {
        id: 'claude-fable-5-2',
        name: 'Claude Fable 5.2 (1M context)',
        group: 'Claude 5 (Frontier)',
      },
      {
        id: 'claude-fable-5-1',
        name: 'Claude Fable 5.1 (1M context)',
        group: 'Claude 5 (Frontier)',
      },
      { id: 'claude-fable-5', name: 'Claude Fable 5 (1M context)', group: 'Claude 5 (Frontier)' },
      { id: 'claude-opus-5-6', name: 'Claude Opus 5.6 (1M context)', group: 'Claude 5 (Frontier)' },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5 (1M context)', group: 'Claude 5 (Frontier)' },
      { id: 'claude-opus-5', name: 'Claude Opus 5 (1M context)', group: 'Claude 5 (Frontier)' },
      {
        id: 'claude-sonnet-5-6',
        name: 'Claude Sonnet 5.6 (1M context)',
        group: 'Claude 5 (Frontier)',
      },
      {
        id: 'claude-sonnet-5-5',
        name: 'Claude Sonnet 5.5 (1M context)',
        group: 'Claude 5 (Frontier)',
      },
      { id: 'claude-sonnet-5', name: 'Claude Sonnet 5 (1M context)', group: 'Claude 5 (Frontier)' },
      {
        id: 'claude-haiku-5-5',
        name: 'Claude Haiku 5.5 (1M context)',
        group: 'Claude 5 (Frontier)',
      },
    ],
  },
  {
    label: 'Claude 4 (Extended context)',
    models: [
      {
        id: 'claude-opus-4-6[1m]',
        name: 'Claude Opus 4.6 (1M context)',
        group: 'Claude 4 (Extended context)',
      },
      {
        id: 'claude-sonnet-4-6[1m]',
        name: 'Claude Sonnet 4.6 (1M context)',
        group: 'Claude 4 (Extended context)',
      },
    ],
  },
  {
    label: 'Claude 4 (Latest)',
    models: [
      { id: 'claude-opus-4-8', name: 'Claude Opus 4.8 (1M context)', group: 'Claude 4 (Latest)' },
      { id: 'claude-opus-4-7', name: 'Claude Opus 4.7 (1M context)', group: 'Claude 4 (Latest)' },
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', group: 'Claude 4 (Latest)' },
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', group: 'Claude 4 (Latest)' },
      { id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5', group: 'Claude 4 (Latest)' },
    ],
  },
  modelGroup('Claude 4 (Deprecated)', [
    {
      id: 'claude-opus-4-5-20251101',
      name: 'Claude Opus 4.5 (Deprecated; retires 2027-01-22)',
    },
  ]),
];

// ---------------------------------------------------------------------------
// OpenAI Codex models
// ---------------------------------------------------------------------------

const CODEX_MODELS: ModelGroup[] = [
  modelGroup('GPT-6.3 / 6.2 / 6.1 / 6 (Latest)', [
    { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' },
    { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' },
    { id: 'gpt-6-astra', name: 'GPT-6 Astra' },
    { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' },
    { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' },
    { id: 'gpt-6-sol', name: 'GPT-6 Sol' },
    { id: 'gpt-6-luna', name: 'GPT-6 Luna' },
  ]),
  modelGroup('GPT-5.6 (Legacy)', [
    { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol (Legacy; API key or eligible workspace only)' },
    { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra (Legacy; API key or eligible workspace only)' },
    { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna' },
  ]),
  modelGroup('GPT-5.5 / 5.2 (Legacy)', [
    { id: 'gpt-5.5', name: 'GPT-5.5 (API key only)' },
    { id: 'gpt-5.2', name: 'GPT-5.2 (Deprecated for ChatGPT sign-in)' },
  ]),
  modelGroup('GPT-5.4 (Legacy; API key only)', [
    { id: 'gpt-5.4', name: 'GPT-5.4 (API key only)' },
    { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini (API key only)' },
  ]),
];

// ---------------------------------------------------------------------------
// OpenCode models
// ---------------------------------------------------------------------------

// Active models.dev opencode/opencode-go snapshot checked 2026-12-28.
const OPENCODE_MODELS: ModelGroup[] = [
  modelGroup('OpenCode', [
    { id: 'opencode/kimi-k3.1-pro-fast', name: 'Kimi K3.1 Pro Fast' },
    { id: 'opencode/hy4', name: 'Hy4' },
    { id: 'opencode/glm-5.3-fast', name: 'GLM-5.3 Fast' },
    { id: 'opencode/deepseek-v4.1-flash-fast', name: 'DeepSeek V4.1 Flash 1214 Fast' },
    { id: 'opencode/minimax-m3.1-flash', name: 'MiniMax M3.1 Flash' },
    { id: 'opencode/gemini-helium', name: 'Gemini Helium' },
    { id: 'opencode/nemotron-3.5-super-vl', name: 'Nemotron 3.5 Super VL' },
    { id: 'opencode/muse-ember-1.1', name: 'Muse Ember 1.1' },
    { id: 'opencode/gpt-6.3-astra', name: 'GPT-6.3 Astra' },
    { id: 'opencode/muse-ember-1.1-free', name: 'Muse Ember 1.1 Free' },
    { id: 'opencode/deepseek-v4.1-flash-ultra-fast', name: 'DeepSeek V4.1 Flash 1214 Ultra Fast' },
    { id: 'opencode/flint-v1.1-free', name: 'Flint 1.1 Free' },
    { id: 'opencode/amazon-ergo-1.0', name: 'Amazon Ergo 1.0' },
    { id: 'opencode/qwen3.8-omni-flash', name: 'Qwen3.8 Omni Flash' },
    { id: 'opencode/gemini-4-neon', name: 'Gemini 4 Neon' },
    { id: 'opencode/gpt-6.2-astra', name: 'GPT-6.2 Astra' },
    { id: 'opencode/gpt-6.2-sol', name: 'GPT-6.2 Sol' },
    { id: 'opencode/hy4-flash-free', name: 'Hy4.1 flash Free' },
    { id: 'opencode/gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
    { id: 'opencode/gemini-4-carbon', name: 'Gemini 4 Carbon' },
    { id: 'opencode/claude-fable-5-2', name: 'Claude Fable 5.2' },
    { id: 'opencode/muse-ember-1.0', name: 'Muse Ember 1.0' },
    { id: 'opencode/muse-wonder-1.0', name: 'Muse Wonder' },
    { id: 'opencode/deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash 1214 Free' },
    { id: 'opencode/mistral-large-4', name: 'Mistral Large 4' },
    { id: 'opencode/claude-haiku-5-5', name: 'Claude Haiku 5.5' },
    { id: 'opencode/gemini-4-argon', name: 'Gemini 4 Argon' },
    { id: 'opencode/qwen3.8-max', name: 'Qwen3.8 Max' },
    { id: 'opencode/gpt-5.4', name: 'GPT-5.4' },
    { id: 'opencode/claude-haiku-4-5', name: 'Claude Haiku 4.5' },
    { id: 'opencode/gpt-5.4-pro', name: 'GPT-5.4 Pro' },
    { id: 'opencode/muse-spark-1.3', name: 'Muse Spark 1.3' },
    { id: 'opencode/gpt-5.5-pro', name: 'GPT-5.5 Pro' },
    { id: 'opencode/grok-4.7', name: 'Grok 4.7' },
    { id: 'opencode/gpt-5.4-nano', name: 'GPT-5.4 Nano' },
    { id: 'opencode/gpt-5.2-codex', name: 'GPT-5.2 Codex' },
    { id: 'opencode/gpt-5.1-codex', name: 'GPT-5.1 Codex' },
    { id: 'opencode/glm-5.3-flash', name: 'GLM-5.3-Flash' },
    { id: 'opencode/kimi-k3', name: 'Kimi K3' },
    { id: 'opencode/gpt-5-codex', name: 'GPT-5 Codex' },
    { id: 'opencode/qwen3.5-plus', name: 'Qwen3.5 Plus' },
    { id: 'opencode/claude-opus-4-5', name: 'Claude Opus 4.5' },
    { id: 'opencode/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1214' },
    { id: 'opencode/gpt-5.3-codex', name: 'GPT-5.3 Codex' },
    { id: 'opencode/minimax-m2.5', name: 'MiniMax-M2.5' },
    { id: 'opencode/gpt-5-nano', name: 'GPT-5 Nano' },
    { id: 'opencode/claude-opus-5-5', name: 'Claude Opus 5.5' },
    { id: 'opencode/claude-fable-5-1', name: 'Claude Fable 5.1' },
    { id: 'opencode/gemini-3.6-flash', name: 'Gemini 3.6 Flash' },
    { id: 'opencode/gpt-5.3-codex-spark', name: 'GPT-5.3 Codex Spark' },
    { id: 'opencode/gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite' },
    { id: 'opencode/gpt-6-astra', name: 'GPT-6 Astra' },
    { id: 'opencode/gpt-6.1-sol', name: 'GPT-6.1 Sol' },
    { id: 'opencode/grok-4.5', name: 'Grok 4.5' },
    { id: 'opencode/gpt-5.1', name: 'GPT-5.1' },
    { id: 'opencode/claude-opus-5', name: 'Claude Opus 5' },
    { id: 'opencode/minimax-m2.7', name: 'MiniMax-M2.7' },
    { id: 'opencode/gemini-3.5-flash', name: 'Gemini 3.5 Flash' },
    { id: 'opencode/claude-fable-5', name: 'Claude Fable 5' },
    { id: 'opencode/mimo-v2.6-flash-free', name: 'MiMo-V2.6-Flash Free' },
    { id: 'opencode/muse-spark-1.2', name: 'Muse Spark 1.2' },
    { id: 'opencode/gpt-5.4-mini', name: 'GPT-5.4 Mini' },
    { id: 'opencode/minimax-m3', name: 'MiniMax-M3' },
    { id: 'opencode/gpt-5.6-luna', name: 'GPT-5.6 Luna' },
    { id: 'opencode/qwen3.8-flash', name: 'Qwen3.8 Flash' },
    { id: 'opencode/gpt-5.1-codex-max', name: 'GPT-5.1 Codex Max' },
    { id: 'opencode/gpt-5.2', name: 'GPT-5.2' },
    { id: 'opencode/claude-opus-4-8', name: 'Claude Opus 4.8' },
    { id: 'opencode/gpt-5.5', name: 'GPT-5.5' },
    { id: 'opencode/claude-sonnet-5', name: 'Claude Sonnet 5' },
    { id: 'opencode/claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    { id: 'opencode/nemotron-3.5-lightning-free', name: 'Nemotron 3.5 Lightning Free' },
    { id: 'opencode/claude-opus-4-6', name: 'Claude Opus 4.6' },
    { id: 'opencode/gemini-3.7-flash', name: 'Gemini 3.7 Flash' },
    { id: 'opencode/grok-build-0.1', name: 'Grok Build 0.1' },
    { id: 'opencode/gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
    { id: 'opencode/gpt-6-luna', name: 'GPT-6 Luna' },
    { id: 'opencode/deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
    { id: 'opencode/claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
    { id: 'opencode/big-pickle', name: 'Big Pickle' },
    { id: 'opencode/qwen3.6-plus', name: 'Qwen3.6 Plus' },
    { id: 'opencode/gpt-5.6-terra', name: 'GPT-5.6 Terra' },
    { id: 'opencode/gpt-5.1-codex-mini', name: 'GPT-5.1 Codex Mini' },
    { id: 'opencode/glm-5.3', name: 'GLM-5.3' },
    { id: 'opencode/claude-opus-4-7', name: 'Claude Opus 4.7' },
    { id: 'opencode/gpt-5', name: 'GPT-5' },
    { id: 'opencode/grok-4.6', name: 'Grok 4.6' },
    { id: 'opencode/gpt-5.6-sol', name: 'GPT-5.6 Sol' },
    { id: 'opencode/nemotron-3.5-super-vl-free', name: 'Nemotron 3.5 Super VL Free' },
    { id: 'opencode/gpt-6-sol', name: 'GPT-6 Sol' },
    { id: 'opencode/iceman-free', name: 'Iceman Free' },
    { id: 'opencode/kimi-k3.1-pro', name: 'Kimi K3.1 Pro' },
    { id: 'opencode/claude-sonnet-5-6', name: 'Claude Sonnet 5.6' },
    { id: 'opencode/claude-opus-5-6', name: 'Claude Opus 5.6' },
    { id: 'opencode/subq-savant-1.4', name: 'SubQ Savant 1.4' },
    { id: 'opencode/subq-savant-1.5', name: 'SubQ Savant 1.5' },
  ]),
  modelGroup('OpenCode Go', [
    { id: 'opencode-go/kimi-k3.1-pro-fast', name: 'Kimi K3.1 Pro Fast' },
    { id: 'opencode-go/glm-5.3-fast', name: 'GLM-5.3 Fast' },
    { id: 'opencode-go/deepseek-v4.1-flash-fast', name: 'DeepSeek V4.1 Flash 1214 Fast' },
    { id: 'opencode-go/muse-ember-1.1', name: 'Muse Ember 1.1' },
    { id: 'opencode-go/longcat-2.5', name: 'LongCat-2.5' },
    { id: 'opencode-go/qwen4-max', name: 'Qwen4 Max' },
    { id: 'opencode-go/iceman-contributor-free', name: 'Iceman Contributor Free' },
    { id: 'opencode-go/gemini-4-argon', name: 'Gemini 4 Argon' },
    { id: 'opencode-go/kimi-k3.1-pro', name: 'Kimi K3.1 Pro' },
    { id: 'opencode-go/minimax-m3.1-flash', name: 'MiniMax M3.1 Flash' },
    { id: 'opencode-go/mimo-v2.6-pro', name: 'MiMo-V2.6-Pro' },
    { id: 'opencode-go/grok-4.7', name: 'Grok 4.7' },
    { id: 'opencode-go/glm-5.3-flash', name: 'GLM-5.3-Flash' },
    { id: 'opencode-go/qwen3.8-max', name: 'Qwen3.8 Max' },
    { id: 'opencode-go/kimi-k3', name: 'Kimi K3' },
    { id: 'opencode-go/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1214' },
    { id: 'opencode-go/claude-haiku-5-5', name: 'Claude Haiku 5.5' },
    { id: 'opencode-go/mimo-v2.6-flash', name: 'MiMo-V2.6-Flash' },
    { id: 'opencode-go/minimax-m3', name: 'MiniMax-M3' },
    { id: 'opencode-go/gpt-5.6-luna', name: 'GPT-5.6 Luna' },
    { id: 'opencode-go/qwen3.8-flash', name: 'Qwen3.8 Flash' },
    { id: 'opencode-go/gpt-6-luna', name: 'GPT-6 Luna' },
    { id: 'opencode-go/deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
    { id: 'opencode-go/glm-5.3', name: 'GLM-5.3' },
    { id: 'opencode-go/qwen3.7-plus', name: 'Qwen3.7 Plus' },
    { id: 'opencode-go/hy4', name: 'Hy4' },
    { id: 'opencode-go/step-5', name: 'Step 5' },
    { id: 'opencode-go/hy4-flash', name: 'Hy4.1 flash' },
    { id: 'opencode-go/glm-5.4', name: 'GLM-5.4' },
    { id: 'opencode-go/beam-contributor', name: 'Beam Contributor' },
    { id: 'opencode-go/minimax-m4', name: 'MiniMax M4' },
    { id: 'opencode-go/kimi-k3.2-flash', name: 'Kimi K3.2 Flash' },
    { id: 'opencode-go/subq-savant-1.4', name: 'SubQ Savant 1.4' },
    { id: 'opencode-go/subq-savant-1.5', name: 'SubQ Savant 1.5' },
  ]),
];

// ---------------------------------------------------------------------------
// Mistral Vibe models
// ---------------------------------------------------------------------------

// Vibe's documented models; SAM dynamically registers raw API IDs in vibe_config.go.
const MISTRAL_MODELS: ModelGroup[] = [
  {
    label: 'Frontier (Latest)',
    models: [
      {
        id: 'deepseek-v4-1-flash-1017',
        name: 'DeepSeek V4.1 Flash 1017 (Preview)',
        group: 'Frontier (Latest)',
      },
      { id: 'mistral-large-4-0', name: 'Mistral Large 4', group: 'Frontier (Latest)' },
      { id: 'zai-glm-5-4', name: 'Z.ai GLM 5.4', group: 'Frontier (Latest)' },
      { id: 'zai-glm-5-3-flash', name: 'Z.ai GLM 5.3 Flash', group: 'Frontier (Latest)' },
      { id: 'zai-glm-5-3', name: 'Z.ai GLM 5.3', group: 'Frontier (Latest)' },
      { id: 'mistral-large-latest', name: 'Mistral Large (latest)', group: 'Frontier (Latest)' },
      { id: 'mistral-small-latest', name: 'Mistral Small 4', group: 'Frontier (Latest)' },
    ],
  },
  {
    label: 'Edge / Efficient',
    models: [
      { id: 'ministral-14b-latest', name: 'Ministral 3 14B', group: 'Edge / Efficient' },
      { id: 'ministral-8b-latest', name: 'Ministral 3 8B', group: 'Edge / Efficient' },
      { id: 'ministral-3b-latest', name: 'Ministral 3 3B', group: 'Edge / Efficient' },
    ],
  },
  modelGroup('Legacy (Deprecated)', [
    { id: 'codestral-latest', name: 'Codestral (Deprecated; retires 2026-12-31)' },
    {
      id: 'mistral-medium-latest',
      name: 'Mistral Medium 3.5 (Deprecated; retires 2027-04-30)',
    },
  ]),
];

// ---------------------------------------------------------------------------
// Google Gemini models
// ---------------------------------------------------------------------------

const GEMINI_MODELS: ModelGroup[] = [
  modelGroupFromTuples('Gemini 4 (Latest)', [
    ['gemini-4-carbon', 'Gemini 4 Carbon'],
    ['gemini-4-neon', 'Gemini 4 Neon'],
    ['gemini-4-hydrogen', 'Gemini 4 Hydrogen'],
    ['gemini-4-argon', 'Gemini 4 Argon (Deprecated; routes to Carbon 2026-12-15)'],
  ]),
  modelGroupFromTuples('Gemini 3', [
    ['gemini-3.8-flash', 'Gemini 3.8 Flash'],
    ['gemini-3.7-flash', 'Gemini 3.7 Flash (Deprecated; routes to 3.8)'],
    ['gemini-3.6-flash', 'Gemini 3.6 Flash'],
    ['gemini-3.5-flash', 'Gemini 3.5 Flash (Legacy; routes to 3.6)'],
    ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite'],
    ['gemini-3.1-pro-preview', 'Gemini 3.1 Pro Preview'],
    ['gemini-3-flash-preview', 'Gemini 3 Flash Preview'],
    ['gemini-3.1-flash-lite', 'Gemini 3.1 Flash-Lite'],
  ]),
  modelGroupFromTuples('Gemini 2.5 (Legacy; existing users)', [
    ['gemini-2.5-pro', 'Gemini 2.5 Pro (Deprecated; routes to 3.8)'],
    ['gemini-2.5-flash', 'Gemini 2.5 Flash (Deprecated; routes to 3.5 Flash-Lite)'],
    ['gemini-2.5-flash-lite', 'Gemini 2.5 Flash-Lite'],
  ]),
];

// ---------------------------------------------------------------------------
// Google Antigravity models
// ---------------------------------------------------------------------------

// Values of the `model` session config option advertised by agy-acp-server 1.4.5 with
// Gemini API key auth. Antigravity offers Claude and GPT models only to ACP clients it
// recognises by name, and SAM is not one of them.
const ANTIGRAVITY_MODELS: ModelGroup[] = [
  modelGroupFromTuples('Gemini', [
    ['gemini-3.8-flash', 'Gemini 3.8 Flash'],
    ['gemini-3.7-flash', 'Gemini 3.7 Flash'],
    ['gemini-3.6-flash', 'Gemini 3.6 Flash'],
    ['gemini-3.5-flash', 'Gemini 3.5 Flash'],
    ['gemini-3.1-pro', 'Gemini 3.1 Pro'],
  ]),
];

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/** Model catalog keyed by agent type. Agents not listed here have no known models. */
const MODEL_CATALOG: Partial<Record<AgentType, ModelGroup[]>> = {
  'claude-code': CLAUDE_MODELS,
  'openai-codex': CODEX_MODELS,
  'mistral-vibe': MISTRAL_MODELS,
  'google-gemini': GEMINI_MODELS,
  'google-antigravity': ANTIGRAVITY_MODELS,
  opencode: OPENCODE_MODELS,
};

/** Get the model groups for a given agent type. Returns empty array if none defined. */
export function getModelGroupsForAgent(agentType: string): ModelGroup[] {
  return MODEL_CATALOG[agentType as AgentType] ?? [];
}

/** Get a flat list of all model definitions for a given agent type. */
export function getModelsForAgent(agentType: string): ModelDefinition[] {
  return getModelGroupsForAgent(agentType).flatMap((g) => g.models);
}

/** Check if a model ID is in the catalog for a given agent type. */
export function isKnownModel(agentType: string, modelId: string): boolean {
  return getModelsForAgent(agentType).some((m) => m.id === modelId);
}
