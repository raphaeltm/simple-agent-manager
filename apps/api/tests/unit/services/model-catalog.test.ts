import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_MODEL_CATALOG_CACHE_TTL_SECONDS,
  DEFAULT_MODEL_CATALOG_SOURCE_URL,
  getModelCatalogForAgent,
  normalizeOpenCodeModelGroups,
} from '../../../src/services/model-catalog';

interface MockKv {
  get: ReturnType<typeof vi.fn>;
  put: ReturnType<typeof vi.fn>;
}

function makeKv(cached: unknown = null): MockKv & KVNamespace {
  return {
    get: vi.fn().mockResolvedValue(cached),
    put: vi.fn().mockResolvedValue(undefined),
  } as unknown as MockKv & KVNamespace;
}

function makeEnv(overrides: Record<string, unknown> = {}) {
  return {
    KV: makeKv(),
    ...overrides,
  } as Parameters<typeof getModelCatalogForAgent>[0];
}

function modelsDevCatalog() {
  return {
    opencode: {
      name: 'OpenCode Zen',
      models: {
        sonnet: { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
        deprecated: { id: 'old-model', name: 'Old Model', status: 'deprecated' },
      },
    },
    'opencode-go': {
      name: 'OpenCode Go',
      models: {
        glm: { id: 'glm-5.3', name: 'GLM-5.3' },
      },
    },
  };
}

describe('model catalog service', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns static catalog responses for non-OpenCode agents', async () => {
    const catalog = await getModelCatalogForAgent(makeEnv(), 'claude-code');

    expect(catalog.source).toBe('static');
    expect(catalog.updatedAt).toBeNull();
    expect(catalog.groups.length).toBeGreaterThan(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('serves current static choices and retirement labels without fetching upstream', async () => {
    const claude = await getModelCatalogForAgent(makeEnv(), 'claude-code');
    const claudeModels = claude.groups.flatMap((group) => group.models);
    expect(claudeModels.some((model) => model.id === 'claude-sonnet-4-5-20250929')).toBe(false);
    expect(claudeModels.find((model) => model.id === 'claude-opus-4-5-20251101')?.name).toContain(
      'retires 2027-01-22'
    );
    const vibe = await getModelCatalogForAgent(makeEnv(), 'mistral-vibe');
    expect(vibe.groups.flatMap((group) => group.models)).toContainEqual({
      id: 'zai-glm-5-4',
      name: 'Z.ai GLM 5.4',
      group: 'Frontier (Latest)',
    });
    expect(
      vibe.groups.find((group) => group.label === 'Legacy (Deprecated)')?.models
    ).toContainEqual({
      id: 'codestral-latest',
      name: 'Codestral (Deprecated; retires 2026-12-31)',
      group: 'Legacy (Deprecated)',
    });
    for (const [id, name] of [
      ['mistral-5-0-flash', 'Mistral 5 Flash (Preview)'],
      ['mistral-5-0-nano', 'Mistral 5 Nano (Preview)'],
    ]) {
      expect(vibe.groups.flatMap((group) => group.models)).toContainEqual({
        id,
        name,
        group: 'Frontier (Latest)',
      });
    }
    const gemini = await getModelCatalogForAgent(makeEnv(), 'google-gemini');
    expect(gemini.groups.flatMap((group) => group.models)).toContainEqual({
      id: 'gemini-helium',
      name: 'Gemini Helium',
      group: 'Gemini 4 (Latest)',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('normalizes OpenCode provider models and filters deprecated entries', () => {
    const groups = normalizeOpenCodeModelGroups(modelsDevCatalog());

    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      label: 'OpenCode Zen',
      models: [{ id: 'opencode/claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
    });
    expect(groups[1]).toMatchObject({
      label: 'OpenCode Go',
      models: [{ id: 'opencode-go/glm-5.3', name: 'GLM-5.3' }],
    });
    expect(groups.flatMap((group) => group.models).some((model) => model.id.includes('old'))).toBe(
      false
    );
  });

  it('fetches OpenCode models dynamically and writes the normalized cache payload', async () => {
    const kv = makeKv();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(modelsDevCatalog()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const catalog = await getModelCatalogForAgent(
      makeEnv({
        KV: kv,
        MODEL_CATALOG_SOURCE_URL: 'https://catalog.example.test/api.json',
        MODEL_CATALOG_CACHE_TTL_SECONDS: '120',
      }),
      'opencode'
    );

    expect(catalog.source).toBe('dynamic');
    expect(catalog.updatedAt).toEqual(expect.any(String));
    expect(catalog.groups.flatMap((group) => group.models).map((model) => model.id)).toEqual([
      'opencode/claude-sonnet-4-6',
      'opencode-go/glm-5.3',
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://catalog.example.test/api.json',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(kv.put).toHaveBeenCalledWith(
      'model-catalog:v1:opencode:active',
      expect.stringContaining('opencode-go/glm-5.3'),
      { expirationTtl: 120 }
    );
  });

  it('returns a cached OpenCode catalog without fetching upstream', async () => {
    const cached = {
      groups: [
        {
          label: 'OpenCode Go',
          models: [{ id: 'opencode-go/glm-5.3', name: 'GLM-5.3', group: 'OpenCode Go' }],
        },
      ],
      updatedAt: '2026-06-27T00:00:00.000Z',
    };
    const catalog = await getModelCatalogForAgent(makeEnv({ KV: makeKv(cached) }), 'opencode');

    expect(catalog).toEqual({
      agentType: 'opencode',
      groups: cached.groups,
      source: 'cache',
      updatedAt: cached.updatedAt,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('falls back to the static OpenCode catalog when upstream fetch fails', async () => {
    fetchMock.mockRejectedValue(new Error('catalog unavailable'));

    const catalog = await getModelCatalogForAgent(makeEnv(), 'opencode');

    expect(catalog.source).toBe('static');
    expect(catalog.updatedAt).toBeNull();
    expect(
      catalog.groups
        .flatMap((group) => group.models)
        .some((model) => model.id === 'opencode-go/glm-5.4')
    ).toBe(true);
    const fallbackIds = catalog.groups.flatMap((group) => group.models).map((model) => model.id);
    expect(fallbackIds).toHaveLength(125);
    expect(catalog.groups.flatMap((group) => group.models)).toContainEqual({
      id: 'opencode/deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash 1214',
      group: 'OpenCode',
    });
    expect(fallbackIds).toEqual(
      expect.arrayContaining([
        'opencode/gpt-6.3-astra',
        'opencode/muse-ember-1.1-free',
        'opencode-go/muse-ember-1.1',
        'opencode/gemini-helium',
        'opencode/kimi-k3.1-pro-fast',
        'opencode-go/deepseek-v4.1-flash-fast',
        'opencode/deepseek-v4.1-flash-ultra-fast',
        'opencode/flint-v1.1-free',
        'opencode/amazon-ergo-1.0',
        'opencode/qwen3.8-omni-flash',
      ])
    );
    for (const id of [
      'opencode/tidepool-alpha-free',
      'opencode-go/muse-ember-1.1-free',
      'opencode-go/muse-spark-1.2-contributor',
      'opencode-go/muse-spark-1.3-contributor',
      'opencode/claude-sonnet-4-5',
      'opencode/flint-40b-free',
      'opencode/tinsel-alpha-free',
      'opencode/seaglass-alpha-free',
    ]) {
      expect(fallbackIds).not.toContain(id);
    }
    expect(fallbackIds).not.toContain('opencode/qwen4-max-free');
    expect(fallbackIds).not.toContain('opencode-go/step-5-preview');
    expect(fetchMock).toHaveBeenCalledWith(
      DEFAULT_MODEL_CATALOG_SOURCE_URL,
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  it('ignores a corrupted cached catalog (array in place of a model object) and re-fetches', async () => {
    const corruptedCached = {
      groups: [
        {
          label: 'OpenCode Zen',
          // A model entry that is itself an array rather than a {id, name, group}
          // object. `v.record()` does not reject arrays outright, so this proves
          // the required-field checks (id/name) are what actually reject it.
          models: [['not', 'an', 'object']],
        },
      ],
      updatedAt: '2026-06-27T00:00:00.000Z',
    };
    const kv = makeKv(corruptedCached);
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(modelsDevCatalog()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const catalog = await getModelCatalogForAgent(makeEnv({ KV: kv }), 'opencode');

    expect(catalog.source).toBe('dynamic');
    expect(fetchMock).toHaveBeenCalled();
  });

  it('ignores a corrupted cached catalog (non-object group) and re-fetches', async () => {
    const corruptedCached = {
      groups: ['not-a-group-object'],
      updatedAt: '2026-06-27T00:00:00.000Z',
    };
    const kv = makeKv(corruptedCached);
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(modelsDevCatalog()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const catalog = await getModelCatalogForAgent(makeEnv({ KV: kv }), 'opencode');

    expect(catalog.source).toBe('dynamic');
    expect(fetchMock).toHaveBeenCalled();
  });

  it('uses default cache TTL when the configured value is outside bounds', async () => {
    const kv = makeKv();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(modelsDevCatalog()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await getModelCatalogForAgent(
      makeEnv({
        KV: kv,
        MODEL_CATALOG_CACHE_TTL_SECONDS: '5',
      }),
      'opencode'
    );

    expect(kv.put).toHaveBeenCalledWith('model-catalog:v1:opencode:active', expect.any(String), {
      expirationTtl: DEFAULT_MODEL_CATALOG_CACHE_TTL_SECONDS,
    });
  });
});
