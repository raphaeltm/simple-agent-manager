/**
 * An agent in SAM AI proxy mode holds a fixed, public stand-in instead of its workspace's callback
 * token (`packages/vm-agent/internal/samtools/ai_route.go`, `AIStandInKey`). SAM must accept it on
 * no route. Every route that verifies a callback token goes through `verifyCallbackToken`
 * (`callback-credential-generation.test.ts` enforces that); here the AI proxy and the workspace
 * callbacks that return credentials are driven for real, each next to a control with a real token.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { handleAppError } from '../../../src/middleware/app-error-handler';
import { aiProxyRoutes } from '../../../src/routes/ai-proxy';
import { aiProxyAnthropicRoutes } from '../../../src/routes/ai-proxy-anthropic';
import { aiProxyPassthroughRoutes } from '../../../src/routes/ai-proxy-passthrough';
import { runtimeRoutes } from '../../../src/routes/workspaces/runtime';
import { signCallbackToken, verifyCallbackToken } from '../../../src/services/jwt';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const goSource = readFileSync(
  resolve(__dirname, '../../../../../packages/vm-agent/internal/samtools/ai_route.go'),
  'utf8'
);
const STAND_IN = /const AIStandInKey = "([^"]+)"/.exec(goSource)?.[1] ?? '';

let keys: { privateKey: string; publicKey: string };
let sqlite: Database.Database;
let env: Env;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  keys = {
    privateKey: await exportPKCS8(pair.privateKey),
    publicKey: await exportSPKI(pair.publicKey),
  };
});

beforeEach(() => {
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema as unknown as Record<string, unknown>);
  sqlite.exec(`
    INSERT INTO nodes (id, user_id, status) VALUES ('node-1', 'user-1', 'running');
    INSERT INTO workspaces (id, user_id, project_id, node_id, status)
      VALUES ('ws-1', 'user-1', 'project-1', 'node-1', 'running');
  `);
  env = {
    DATABASE: createSqliteD1(sqlite),
    KV: { get: async () => null, put: async () => undefined },
    JWT_PRIVATE_KEY: keys.privateKey,
    JWT_PUBLIC_KEY: keys.publicKey,
    ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
    BASE_DOMAIN: 'example.test',
    AI_GATEWAY_ID: 'test-gateway',
    CF_ACCOUNT_ID: 'test-account',
  } as unknown as Env;
});

afterEach(() => sqlite.close());

const app = new Hono<{ Bindings: Env }>();
app.onError(handleAppError);
app.route('/ai/v1', aiProxyRoutes);
app.route('/ai/anthropic/v1', aiProxyAnthropicRoutes);
app.route('/ai/proxy', aiProxyPassthroughRoutes);
app.route('/api/workspaces', runtimeRoutes);

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const apiKey = (token: string) => ({ 'x-api-key': token });

// The last value is the answer of the route's own next step, past authentication, to this empty
// request: only the exact status shows that the control got there.
const CALLS: Array<[string, string, (token: string) => Record<string, string>, number]> = [
  ['POST', '/ai/anthropic/v1/messages', bearer, 400],
  ['POST', '/ai/anthropic/v1/messages', apiKey, 400],
  ['POST', '/ai/anthropic/v1/messages/count_tokens', bearer, 400],
  ['POST', '/ai/anthropic/v1/messages/count_tokens', apiKey, 400],
  ['POST', '/ai/v1/responses', bearer, 400],
  ['POST', '/ai/v1/chat/completions', bearer, 400],
  ['GET', '/ai/v1/models', bearer, 200],
  ['POST', '/api/workspaces/ws-1/agent-key', bearer, 404],
  ['GET', '/api/workspaces/ws-1/runtime-assets', bearer, 200],
  ['POST', '/api/workspaces/ws-1/git-token', bearer, 404],
];

async function call(
  method: string,
  path: string,
  headers: Record<string, string>
): Promise<{ status: number; text: string }> {
  const init: RequestInit = {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(method === 'POST' ? { body: '{"agentType":"claude-code"}' } : {}),
  };
  const response = await app.request(path, init, env);
  return { status: response.status, text: await response.text() };
}

describe('the AI key stand-in opens nothing at SAM', () => {
  it('is a fixed string that is not shaped like a token', () => {
    expect(STAND_IN).toMatch(/^sam-[a-z-]+$/);
  });

  it.each(['workspace', 'node'] as const)('is refused as a %s callback token', async (scope) => {
    await expect(
      verifyCallbackToken(STAND_IN, env, { expectedScope: scope })
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it.each(CALLS)('%s %s refuses it and accepts the real credential', async (method, path, as, next) => {
    const refused = await call(method, path, as(STAND_IN));
    expect(refused.status).toBe(401);

    const token = await signCallbackToken('ws-1', env, { callbackGeneration: null });
    const admitted = await call(method, path, as(token));
    expect(admitted.status, admitted.text).toBe(next);
  });

  it('is refused in the address of a passthrough call, which accepts the real credential', async () => {
    const path = (token: string) => `/ai/proxy/${token}/anthropic/v1/messages`;
    expect((await call('POST', path(STAND_IN), apiKey('own-key'))).status).toBe(401);
    const token = await signCallbackToken('ws-1', env, { callbackGeneration: null });
    expect([401, 403]).not.toContain((await call('POST', path(token), apiKey('own-key'))).status);
  });
});
