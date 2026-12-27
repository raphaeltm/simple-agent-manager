vi.mock('../../../src/services/platform-capabilities', async (original) => ({
  ...(await original<typeof import('../../../src/services/platform-capabilities')>()),
  resolveLlmEndpointCapability: async () => null,
}));
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockVerifyAIProxyAuth = vi.fn();
const mockCheckRateLimit = vi.fn();
const mockCheckTokenBudget = vi.fn();
const mockCheckMonthlyCostCap = vi.fn();
const mockCheckAiUsageGate = vi.fn();
const mockIncrementTokenUsage = vi.fn();
const mockIncrementProviderUsage = vi.fn();
const mockResolveUpstreamAuth = vi.fn();
const mockGetPlatformAgentCredential = vi.fn();
const mockFetch = vi.fn();
const mockUpdateAIProxyAgentCredentialAttribution = vi.fn();

vi.stubGlobal('fetch', mockFetch);

vi.mock('drizzle-orm/d1', () => ({ drizzle: () => ({}) }));
vi.mock('../../../src/db/schema', () => ({}));
vi.mock('../../../src/services/ai-proxy-shared', () => {
  class RouteAccountingAuthError extends Error {
    constructor(
      message: string,
      readonly statusCode = 401
    ) {
      super(message);
      this.name = 'AIProxyAuthError';
    }
  }

  return {
    verifyAIProxyAuth: (...args: unknown[]) => mockVerifyAIProxyAuth(...args),
    updateAIProxyAgentCredentialAttribution: (...args: unknown[]) =>
      mockUpdateAIProxyAgentCredentialAttribution(...args),
    extractCallbackToken: (authorization?: string, apiKey?: string) =>
      authorization?.startsWith('Bearer ')
        ? authorization.slice('Bearer '.length)
        : (apiKey ?? null),
    AIProxyAuthError: RouteAccountingAuthError,
    buildAIGatewayMetadata: () => '{"test":"metadata"}',
    buildAnthropicGatewayUrl: () => 'https://gateway.example.com/anthropic/v1/messages',
    buildAnthropicCountTokensUrl: () =>
      'https://gateway.example.com/anthropic/v1/messages/count_tokens',
    buildWorkersAIGatewayUrl: () => 'https://gateway.example.com/workers-ai/v1/chat/completions',
    isAnthropicModel: (id: string) => id.startsWith('claude-'),
  };
});
vi.mock('../../../src/middleware/rate-limit', () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
  createRateLimitKey: (prefix: string, userId: string, window: number) =>
    `${prefix}:${userId}:${window}`,
  getCurrentWindowStart: () => 1000,
}));
// The package's accounting calls these from inside the package; mock its module, not the
// worker re-export (worker modularization W5).
vi.mock('@simple-agent-manager/ai-proxy/internal/ai-token-budget', () => ({
  // No admin allowance: the model-tier gate allows every tier (covered in ai-proxy-model-tiers.test.ts).
  getAdminAiAllowance: async () => null,
  checkAiUsageGate: (...args: unknown[]) => mockCheckAiUsageGate(...args),
  checkTokenBudget: (...args: unknown[]) => mockCheckTokenBudget(...args),
  checkMonthlyCostCap: (...args: unknown[]) => mockCheckMonthlyCostCap(...args),
  incrementTokenUsage: (...args: unknown[]) => mockIncrementTokenUsage(...args),
  incrementProviderUsage: (...args: unknown[]) => mockIncrementProviderUsage(...args),
}));
vi.mock('../../../src/services/ai-billing', () => ({
  resolveUnifiedBillingToken: () => undefined,
  resolveUpstreamAuth: (...args: unknown[]) => mockResolveUpstreamAuth(...args),
}));
vi.mock('../../../src/services/platform-credentials', () => ({
  getPlatformAgentCredential: (...args: unknown[]) => mockGetPlatformAgentCredential(...args),
}));
vi.mock('../../../src/lib/logger', () => ({
  log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
  createModuleLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));

import Database from 'better-sqlite3';

import { aiProxyRoutes } from '../../../src/routes/ai-proxy';
import { aiProxyAnthropicRoutes } from '../../../src/routes/ai-proxy-anthropic';
import { applySqliteMigration, createSqliteD1 } from '../../helpers/sqlite-d1';

type TestEnv = {
  DATABASE: Record<string, never> | D1Database;
  KV: { get: ReturnType<typeof vi.fn> };
  AI_PROXY_ENABLED: string;
  AI_PROXY_ALLOWED_MODELS?: string;
  AI_GATEWAY_ID: string;
  CF_ACCOUNT_ID: string;
  CF_API_TOKEN: string;
  AI_PROXY_REQUEST_BODY_MAX_BYTES?: string;
};

const app = new Hono<{ Bindings: TestEnv }>();
app.route('/ai/anthropic/v1', aiProxyAnthropicRoutes);
app.route('/ai/v1', aiProxyRoutes);

function makeEnv(overrides: Partial<TestEnv> = {}): TestEnv {
  return {
    DATABASE: {},
    KV: { get: vi.fn().mockResolvedValue(null) },
    AI_PROXY_ENABLED: 'true',
    AI_PROXY_ALLOWED_MODELS: '@cf/test/model',
    AI_GATEWAY_ID: 'gateway',
    CF_ACCOUNT_ID: 'acct',
    CF_API_TOKEN: 'cf-token',
    ...overrides,
  };
}

function postChat(body: Record<string, unknown>, env: Partial<TestEnv> = {}) {
  return app.request(
    '/ai/v1/chat/completions',
    {
      method: 'POST',
      headers: { Authorization: 'Bearer ws-token', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    makeEnv(env)
  );
}

function postResponses(body: Record<string, unknown>, env: Partial<TestEnv> = {}) {
  return app.request(
    '/ai/v1/responses',
    {
      method: 'POST',
      headers: { Authorization: 'Bearer ws-token', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    makeEnv({ AI_PROXY_ALLOWED_MODELS: 'gpt-4.1', ...env })
  );
}

function postAnthropic(path: string, body: Record<string, unknown>, env: Partial<TestEnv> = {}) {
  return app.request(
    `/ai/anthropic/v1${path}`,
    {
      method: 'POST',
      headers: { 'x-api-key': 'ws-token', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    makeEnv({ AI_PROXY_ALLOWED_MODELS: 'claude-sonnet-5', ...env })
  );
}

const OPENAI_ENV = { AI_PROXY_ALLOWED_MODELS: 'gpt-4.1' };

function streamFromText(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function allowProxyRequest() {
  mockVerifyAIProxyAuth.mockResolvedValueOnce({
    userId: 'user1',
    workspaceId: 'ws1',
    projectId: 'proj1',
  });
  mockCheckRateLimit.mockResolvedValueOnce({ allowed: true, remaining: 29, resetAt: 9999 });
  mockCheckTokenBudget.mockResolvedValueOnce({ allowed: true });
}

function allowAnthropicPlatformAuth() {
  mockResolveUpstreamAuth.mockResolvedValueOnce({
    headers: { 'x-api-key': 'platform-key' },
    billingMode: 'platform-key',
    credentialReference: 'platform_credentials:anthropic-1',
    credentialSource: 'platform',
    credentialProvider: 'anthropic',
    providerMode: 'platform-key',
  });
}

function expectUsageIncrement(inputTokens: number, outputTokens: number, catalogPriced = true) {
  expect(mockIncrementTokenUsage).toHaveBeenCalledWith(
    expect.anything(),
    'user1',
    inputTokens,
    outputTokens,
    expect.objectContaining({ AI_PROXY_ENABLED: 'true' }),
    // Gateway install: a catalog price goes to the monthly-cap backstop (ai-cost-estimate.ts);
    // a model with no catalog price records no estimate.
    ...(catalogPriced
      ? [expect.objectContaining({ costUsd: expect.any(Number), monthKey: expect.any(String) })]
      : [])
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockCheckAiUsageGate.mockResolvedValue({ allowed: true });
  mockCheckMonthlyCostCap.mockResolvedValue({ allowed: true, costUsd: 0, capUsd: null });
  mockGetPlatformAgentCredential.mockResolvedValue({
    credential: 'openai-key',
    credentialKind: 'api-key',
    credentialId: 'openai-1',
  });
});

describe('OpenAI-compatible AI proxy token accounting', () => {
  it.each([
    [
      'OpenAI chat',
      () => postChat({ model: 'gpt-4.1', messages: [{ role: 'user', content: 'hi' }] }, OPENAI_ENV),
    ],
    ['OpenAI Responses', () => postResponses({ model: 'gpt-4.1', input: 'hi' })],
    [
      'Workers AI',
      () => postChat({ model: '@cf/test/model', messages: [{ role: 'user', content: 'hi' }] }),
    ],
  ])('returns a sanitized %s error with its retry headers and no usage', async (_name, post) => {
    allowProxyRequest();
    mockFetch.mockResolvedValueOnce(
      new Response('upstream detail that must stay server-side', {
        status: 429,
        headers: {
          'Content-Type': 'text/plain',
          'retry-after': '17',
          'x-ratelimit-remaining-requests': '0',
          'x-upstream-internal': 'hidden',
        },
      })
    );

    const res = await post();

    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: { message: 'AI inference failed (429). Please try again.', type: 'server_error' },
    });
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('retry-after')).toBe('17');
    expect(res.headers.get('x-ratelimit-remaining-requests')).toBe('0');
    expect(res.headers.has('x-upstream-internal')).toBe(false);
    expect(mockFetch).toHaveBeenCalledOnce();
    expect(mockIncrementTokenUsage).not.toHaveBeenCalled();
  });

  it('rejects oversized chat completion bodies before usage gate or upstream fetch', async () => {
    allowProxyRequest();

    const res = await postChat(
      {
        model: '@cf/test/model',
        messages: [{ role: 'user', content: 'x'.repeat(256) }],
      },
      { AI_PROXY_REQUEST_BODY_MAX_BYTES: '128' }
    );

    expect(res.status).toBe(413);
    expect(mockCheckAiUsageGate).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects oversized responses bodies before usage gate or upstream fetch', async () => {
    allowProxyRequest();

    const res = await postResponses(
      {
        model: 'gpt-4.1',
        input: 'x'.repeat(256),
      },
      { AI_PROXY_REQUEST_BODY_MAX_BYTES: '128' }
    );

    expect(res.status).toBe(413);
    expect(mockCheckAiUsageGate).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('increments token usage after a successful Workers AI response', async () => {
    allowProxyRequest();
    mockIncrementTokenUsage.mockResolvedValueOnce({ inputTokens: 10, outputTokens: 4 });
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          choices: [],
          usage: { prompt_tokens: 10, completion_tokens: 4 },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      )
    );

    const res = await postChat({
      model: '@cf/test/model',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(res.status).toBe(200);
    await res.text();
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(init.headers).not.toMatchObject({ 'cf-aig-collect-log': 'false' });
    expectUsageIncrement(10, 4, false);
  });

  it('increments token usage after a successful streaming response', async () => {
    allowProxyRequest();
    const incremented = new Promise<void>((resolve) => {
      mockIncrementTokenUsage.mockImplementationOnce(() => {
        resolve();
        return Promise.resolve({ inputTokens: 11, outputTokens: 5 });
      });
    });
    mockFetch.mockResolvedValueOnce(
      new Response(
        streamFromText(
          [
            'data: {"choices":[{"delta":{"content":"hi"}}]}',
            '',
            'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":5}}',
            '',
            'data: [DONE]',
            '',
            '',
          ].join('\n')
        ),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }
      )
    );

    const res = await postChat({
      model: '@cf/test/model',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(res.status).toBe(200);
    await res.text();
    await incremented;
    expectUsageIncrement(11, 5, false);
  });

  it('does not increment token usage for failed upstream responses', async () => {
    allowProxyRequest();
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'upstream failed' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const res = await postChat({
      model: '@cf/test/model',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(res.status).toBe(500);
    await res.text();
    expect(mockIncrementTokenUsage).not.toHaveBeenCalled();
  });

  it('preserves Anthropic 429 limit headers through the translated chat-completions path', async () => {
    allowProxyRequest();
    allowAnthropicPlatformAuth();
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          type: 'error',
          error: { type: 'rate_limit_error', message: 'overloaded' },
        }),
        {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': '3',
            'anthropic-ratelimit-requests-limit': '100',
            'anthropic-ratelimit-requests-remaining': '0',
            'anthropic-ratelimit-requests-reset': '2026-09-07T10:00:00Z',
          },
        }
      )
    );

    const res = await postChat(
      {
        model: 'claude-sonnet-5',
        messages: [{ role: 'user', content: 'hi' }],
      },
      { AI_PROXY_ALLOWED_MODELS: 'claude-sonnet-5' }
    );

    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('3');
    expect(res.headers.get('anthropic-ratelimit-requests-limit')).toBe('100');
    expect(res.headers.get('anthropic-ratelimit-requests-remaining')).toBe('0');
    expect(res.headers.get('anthropic-ratelimit-requests-reset')).toBe('2026-09-07T10:00:00Z');
    await res.text();
    expect(mockIncrementTokenUsage).not.toHaveBeenCalled();
  });

  it('forwards OpenAI Responses API requests through AI Gateway', async () => {
    allowProxyRequest();
    mockIncrementTokenUsage.mockResolvedValueOnce({ inputTokens: 8, outputTokens: 3 });
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 'resp_1',
          object: 'response',
          usage: { input_tokens: 8, output_tokens: 3 },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      )
    );

    const res = await postResponses({
      model: 'gpt-4.1',
      input: 'Say hi',
    });

    expect(res.status).toBe(200);
    await res.text();
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://gateway.ai.cloudflare.com/v1/acct/gateway/openai/v1/responses');
    expect(init.body).toBe(JSON.stringify({ model: 'gpt-4.1', input: 'Say hi' }));
    expectUsageIncrement(8, 3);
  });

  it('admits GPT-6.1 Sol through the default allowlist and forwards its Responses request', async () => {
    allowProxyRequest();
    mockIncrementTokenUsage.mockResolvedValueOnce({ inputTokens: 6, outputTokens: 2 });
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 'resp_gpt_6_1_sol',
          object: 'response',
          usage: { input_tokens: 6, output_tokens: 2 },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      )
    );

    const tools = [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }];
    const res = await postResponses(
      {
        model: 'gpt-6.1-sol',
        input: 'Use a tool',
        tools,
      },
      { AI_PROXY_ALLOWED_MODELS: undefined }
    );

    expect(res.status).toBe(200);
    await res.text();
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://gateway.ai.cloudflare.com/v1/acct/gateway/openai/v1/responses');
    expect(init.body).toBe(JSON.stringify({ model: 'gpt-6.1-sol', input: 'Use a tool', tools }));
    expectUsageIncrement(6, 2);
  });

  it('directs GPT-6.1 Sol tool calls to the Responses API', async () => {
    allowProxyRequest();

    const res = await postChat(
      {
        model: 'gpt-6.1-sol',
        messages: [{ role: 'user', content: 'Use a tool' }],
        tools: [{ type: 'function', function: { name: 'lookup', parameters: {} } }],
      },
      { AI_PROXY_ALLOWED_MODELS: undefined }
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain('Responses API');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('native Anthropic AI proxy token accounting', () => {
  it('rejects oversized messages bodies before usage gate or upstream auth', async () => {
    allowProxyRequest();

    const res = await postAnthropic(
      '/messages',
      {
        model: 'claude-sonnet-5',
        messages: [{ role: 'user', content: 'x'.repeat(256) }],
      },
      { AI_PROXY_REQUEST_BODY_MAX_BYTES: '128' }
    );

    expect(res.status).toBe(413);
    expect(mockCheckAiUsageGate).not.toHaveBeenCalled();
    expect(mockResolveUpstreamAuth).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects oversized count_tokens bodies before usage gate or upstream auth', async () => {
    allowProxyRequest();

    const res = await postAnthropic(
      '/messages/count_tokens',
      {
        model: 'claude-sonnet-5',
        messages: [{ role: 'user', content: 'x'.repeat(256) }],
      },
      { AI_PROXY_REQUEST_BODY_MAX_BYTES: '128' }
    );

    expect(res.status).toBe(413);
    expect(mockCheckAiUsageGate).not.toHaveBeenCalled();
    expect(mockResolveUpstreamAuth).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('increments token usage after a successful message response', async () => {
    allowProxyRequest();
    allowAnthropicPlatformAuth();
    mockIncrementTokenUsage.mockResolvedValueOnce({ inputTokens: 18, outputTokens: 5 });
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'hello' }],
          model: 'claude-sonnet-5',
          stop_reason: 'end_turn',
          usage: { input_tokens: 18, output_tokens: 5 },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      )
    );

    const res = await postAnthropic('/messages', {
      model: 'claude-sonnet-5',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(res.status).toBe(200);
    await res.text();
    expectUsageIncrement(18, 5);
  });

  it('returns and accounts paid message responses when limit telemetry fails', async () => {
    allowProxyRequest();
    allowAnthropicPlatformAuth();
    mockUpdateAIProxyAgentCredentialAttribution.mockRejectedValueOnce(
      new Error('injected telemetry failure')
    );
    mockIncrementTokenUsage.mockResolvedValueOnce({ inputTokens: 18, outputTokens: 5 });
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'hello' }],
          model: 'claude-sonnet-5',
          stop_reason: 'end_turn',
          usage: { input_tokens: 18, output_tokens: 5 },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      )
    );

    const res = await postAnthropic('/messages', {
      model: 'claude-sonnet-5',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('msg_1');
    expect(mockUpdateAIProxyAgentCredentialAttribution).toHaveBeenCalledOnce();
    expectUsageIncrement(18, 5);
  });

  it('does not increment token usage for count_tokens responses', async () => {
    allowProxyRequest();
    allowAnthropicPlatformAuth();
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ input_tokens: 12 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const res = await postAnthropic('/messages/count_tokens', {
      model: 'claude-sonnet-5',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(res.status).toBe(200);
    await res.text();
    expect(mockCheckAiUsageGate).toHaveBeenCalledOnce();
    expect(mockIncrementTokenUsage).not.toHaveBeenCalled();
  });
});

// Insights slice U: a proxied response's measured usage lands in agent_run_usage, keyed by the
// workspace's run and the credential the proxy forwarded with (rule 62: through the real route).
describe('AI proxy run usage', () => {
  function runUsageDb() {
    const sqlite = new Database(':memory:');
    applySqliteMigration(
      sqlite,
      new URL('../../../src/db/migrations/0253_agent_run_usage.sql', import.meta.url)
    );
    applySqliteMigration(
      sqlite,
      new URL('../../../src/db/migrations/0261_agent_run_usage_admission_hits.sql', import.meta.url)
    );
    return { sqlite, db: createSqliteD1(sqlite) };
  }

  function anthropicMessage() {
    return new Response(
      JSON.stringify({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'hello' }],
        model: 'claude-sonnet-5',
        stop_reason: 'end_turn',
        usage: { input_tokens: 18, output_tokens: 5, cache_read_input_tokens: 400 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  it('records the run’s measured tokens under the forwarded credential', async () => {
    const { sqlite, db } = runUsageDb();
    mockVerifyAIProxyAuth.mockResolvedValueOnce({
      userId: 'user1',
      workspaceId: 'ws1',
      projectId: 'proj1',
      chatSessionId: 'chat-1',
      agentSessionId: 'as-1',
      agentType: 'claude-code',
    });
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: true, remaining: 29, resetAt: 9999 });
    mockCheckTokenBudget.mockResolvedValueOnce({ allowed: true });
    allowAnthropicPlatformAuth();
    mockIncrementTokenUsage.mockResolvedValueOnce({ inputTokens: 18, outputTokens: 5 });
    mockFetch.mockResolvedValueOnce(anthropicMessage());

    const res = await postAnthropic(
      '/messages',
      { model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'hi' }] },
      { DATABASE: db }
    );
    expect(res.status).toBe(200);
    await res.text();
    await vi.waitFor(() =>
      expect(sqlite.prepare('SELECT * FROM agent_run_usage').all()).toEqual([
        expect.objectContaining({
          project_id: 'proj1',
          chat_session_id: 'chat-1',
          workspace_id: 'ws1',
          source: 'ai_proxy',
          model: 'claude-sonnet-5',
          credential_key: 'platform_credentials:anthropic-1',
          credential_source: 'platform',
          input_tokens: 18,
          output_tokens: 5,
          cache_read_tokens: 400,
        }),
      ])
    );
    expectUsageIncrement(18, 5);
  });

  it('records nothing for a workspace with no run bound to it, and still accounts the budget', async () => {
    const { sqlite, db } = runUsageDb();
    allowProxyRequest(); // no chatSessionId
    allowAnthropicPlatformAuth();
    mockIncrementTokenUsage.mockResolvedValueOnce({ inputTokens: 18, outputTokens: 5 });
    mockFetch.mockResolvedValueOnce(anthropicMessage());

    const res = await postAnthropic(
      '/messages',
      { model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'hi' }] },
      { DATABASE: db }
    );
    expect(res.status).toBe(200);
    await res.text();
    expectUsageIncrement(18, 5);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM agent_run_usage').get()).toEqual({ n: 0 });
  });
});
