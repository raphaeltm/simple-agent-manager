/**
 * The SAM MCP token exchange answers its refusals in the shape the VM agent recognises.
 *
 * After a restart the VM agent exchanges each session's old MCP token at
 * `POST /api/workspaces/:id/mcp-token/rotate`. It stops exchanging only on an answer it can
 * attribute to SAM (`callbackresponse.ReadAnswer` in packages/vm-agent): the status, JSON
 * Content-Type, the `error` code that belongs to that status, and a non-empty `message`. Any
 * other answer is retried as if a proxy had sent it. These tests drive the real Worker
 * (`SELF.fetch` → index.ts → app.onError) on real D1, one case per refusal state, and pin all
 * four, so a route change that drops one is caught here and not as a retry loop on a VM.
 */
import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

import type { Env } from '../../src/env';
import { signCallbackToken } from '../../src/services/jwt';
import { type McpTokenData, storeMcpToken } from '../../src/services/mcp-token';
import {
  seedInstallation,
  seedNode,
  seedProject,
  seedUser,
  seedWorkspace,
} from './helpers/seed-d1';

const testEnv = env as unknown as Env;
const PREFIX = `mcprot-${Date.now()}`;
const USER_ID = `${PREFIX}-user`;
const INSTALLATION_ID = `${PREFIX}-installation`;
const PROJECT_ID = `${PREFIX}-project`;
const NODE_ID = `${PREFIX}-node`;
const WS_ACTIVE = `${PREFIX}-ws-active`;
const WS_OTHER = `${PREFIX}-ws-other`;
const WS_STOPPED = `${PREFIX}-ws-stopped`;
const WS_MISSING = `${PREFIX}-ws-missing`;
const MCP_TOKEN = `${PREFIX}-mcp-token-active`;
const MCP_TOKEN_UNKNOWN = `${PREFIX}-mcp-token-never-issued`;

function tokenData(workspaceId: string): McpTokenData {
  return {
    taskId: '',
    projectId: PROJECT_ID,
    userId: USER_ID,
    workspaceId,
    callbackGeneration: null,
    createdAt: new Date().toISOString(),
  };
}

function rotate(workspaceId: string, workspaceToken: string | null, body: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (workspaceToken) headers.Authorization = `Bearer ${workspaceToken}`;
  return SELF.fetch(`https://api.test.example.com/api/workspaces/${workspaceId}/mcp-token/rotate`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

/** Asserts the full shape ReadAnswer recognises and returns the code. */
async function samRefusal(response: Response, status: number): Promise<string> {
  expect(response.status).toBe(status);
  expect(response.headers.get('Content-Type') ?? '').toMatch(/^application\/json\b/);
  const body = (await response.json()) as { error?: unknown; message?: unknown };
  expect(typeof body.message === 'string' && body.message.trim().length > 0).toBe(true);
  return typeof body.error === 'string' ? body.error : '';
}

let activeToken: string;

beforeAll(async () => {
  await seedUser(USER_ID);
  await seedInstallation(INSTALLATION_ID, USER_ID);
  await seedProject(PROJECT_ID, USER_ID, INSTALLATION_ID);
  await seedNode(NODE_ID, USER_ID);
  const project = { projectId: PROJECT_ID };
  await seedWorkspace(WS_ACTIVE, NODE_ID, USER_ID, { ...project, status: 'running' });
  await seedWorkspace(WS_OTHER, NODE_ID, USER_ID, { ...project, status: 'running' });
  await seedWorkspace(WS_STOPPED, NODE_ID, USER_ID, { ...project, status: 'stopped' });
  await storeMcpToken(testEnv.KV, MCP_TOKEN, tokenData(WS_ACTIVE), testEnv);
  activeToken = await signCallbackToken(WS_ACTIVE, testEnv, { callbackGeneration: null });
});

describe('POST /api/workspaces/:id/mcp-token/rotate refusals', () => {
  it('owner control: the current token is answered with 200 and a token', async () => {
    const response = await rotate(WS_ACTIVE, activeToken, { mcpToken: MCP_TOKEN });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { token?: unknown };
    expect(body.token).toBe(MCP_TOKEN);
  });

  it('refuses a missing workspace credential with 401 UNAUTHORIZED', async () => {
    const response = await rotate(WS_ACTIVE, null, { mcpToken: MCP_TOKEN });
    expect(await samRefusal(response, 401)).toBe('UNAUTHORIZED');
  });

  it('refuses an unverifiable workspace credential with 401 UNAUTHORIZED', async () => {
    const response = await rotate(WS_ACTIVE, 'not-a-jwt', { mcpToken: MCP_TOKEN });
    expect(await samRefusal(response, 401)).toBe('UNAUTHORIZED');
  });

  it("refuses another workspace's credential with 403 FORBIDDEN", async () => {
    const response = await rotate(WS_OTHER, activeToken, { mcpToken: MCP_TOKEN });
    expect(await samRefusal(response, 403)).toBe('FORBIDDEN');
  });

  it('refuses an MCP token issued to another workspace with 403 FORBIDDEN', async () => {
    const otherToken = await signCallbackToken(WS_OTHER, testEnv, { callbackGeneration: null });
    const response = await rotate(WS_OTHER, otherToken, { mcpToken: MCP_TOKEN });
    expect(await samRefusal(response, 403)).toBe('FORBIDDEN');
  });

  it.each([
    ['stopped workspace', WS_STOPPED],
    ['workspace row that no longer exists', WS_MISSING],
  ])('ends the exchange for a %s with 410 GONE', async (_label, workspaceId) => {
    const token = await signCallbackToken(workspaceId, testEnv, { callbackGeneration: null });
    const response = await rotate(workspaceId, token, { mcpToken: MCP_TOKEN });
    expect(await samRefusal(response, 410)).toBe('GONE');
  });

  it('refuses an MCP token SAM never issued with 404 NOT_FOUND', async () => {
    const response = await rotate(WS_ACTIVE, activeToken, { mcpToken: MCP_TOKEN_UNKNOWN });
    expect(await samRefusal(response, 404)).toBe('NOT_FOUND');
  });

  it.each([
    ['a body that is not JSON', '{'],
    ['an empty MCP token', { mcpToken: '' }],
    ['a missing MCP token', {}],
  ])('refuses %s with 400 BAD_REQUEST', async (_label, body) => {
    const response = await rotate(WS_ACTIVE, activeToken, body);
    expect(await samRefusal(response, 400)).toBe('BAD_REQUEST');
  });
});
