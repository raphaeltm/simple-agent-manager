/**
 * Node Agent Contract Tests
 *
 * Tests that the TypeScript HTTP client (node-agent.ts) sends correctly-shaped
 * payloads, that JWT tokens have correct claims, and that response/error
 * parsing follows the documented contract.
 */
import { readFileSync } from 'node:fs';

import {
  AgentSessionResponseSchema,
  CallbackTokenClaimsSchema,
  CreateAgentSessionAgentRequestSchema,
  CreateWorkspaceAgentRequestSchema,
  CreateWorkspaceAgentResponseSchema,
  DeleteWorkspaceAgentResponseSchema,
  ErrorResponseSchema,
  HealthResponseSchema,
  JWT_ALGORITHM,
  JWT_AUDIENCES,
  MAX_BATCH_SIZE,
  NodeManagementTokenClaimsSchema,
  PersistMessageBatchRequestSchema,
  PersistMessageBatchResponseSchema,
  ProvisioningFailedRequestSchema,
  ProvisioningFailedResponseSchema,
  WorkspaceReadyRequestSchema,
  WorkspaceReadyResponseSchema,
} from '@simple-agent-manager/shared';
import { decodeJwt } from 'jose';
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { D1_WITHOUT_CALLBACK_ROWS } from '../helpers/callback-generation-d1';

// =============================================================================
// Key generation for JWT tests
// =============================================================================

const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
const [testPrivateKey, testPublicKey] = await Promise.all([
  exportPKCS8(privateKey),
  exportSPKI(publicKey),
]);

const fetchWithTimeoutMock = vi.fn();
vi.doMock('../../src/services/telemetry', () => ({
  recordNodeRoutingMetric: vi.fn(),
}));
vi.doMock('../../src/services/fetch-timeout', () => ({
  fetchWithTimeout: fetchWithTimeoutMock,
  getTimeoutMs: vi.fn().mockReturnValue(30_000),
}));
const { createAgentSessionOnNode, createWorkspaceOnNode, deleteWorkspaceOnNode } =
  await import('../../src/services/node-agent');

function deletionIdentity(workspaceId: string) {
  return {
    workspaceId,
    nodeId: 'node-abc',
    userId: 'user-123',
    nodeRuntimeIncarnationId: 'incarnation',
    workspaceGeneration: 'generation',
  };
}

function makeNodeAgentTestEnv() {
  return {
    BASE_DOMAIN: 'example.com',
    JWT_PRIVATE_KEY: testPrivateKey,
    JWT_PUBLIC_KEY: testPublicKey,
    NODE_AGENT_REQUEST_TIMEOUT_MS: '30000',
  } as any;
}

afterEach(() => {
  vi.restoreAllMocks();
});

// =============================================================================
// Schema Validation Tests: Control Plane -> VM Agent
// =============================================================================

describe('Contract schemas: Control Plane -> VM Agent', () => {
  describe('GET /health response', () => {
    it('validates a correct health response', () => {
      const response = {
        status: 'healthy',
      };
      const result = HealthResponseSchema.safeParse(response);
      expect(result.success).toBe(true);
    });

    it('rejects health response with wrong status literal', () => {
      const response = {
        status: 'unhealthy',
      };
      const result = HealthResponseSchema.safeParse(response);
      expect(result.success).toBe(false);
    });

    it('accepts health response with extra fields (forward compat)', () => {
      const response = {
        status: 'healthy',
        extra: 'ignored',
      };
      const result = HealthResponseSchema.safeParse(response);
      expect(result.success).toBe(true);
    });
  });

  describe('POST /workspaces request', () => {
    it('validates a correct create workspace request', () => {
      const request = {
        workspaceId: 'ws-abc123',
        repository: 'owner/repo',
        branch: 'main',
        callbackToken: 'jwt-token-here',
        gitUserName: 'John Doe',
        gitUserEmail: 'john@example.com',
        githubId: '12345',
      };
      const result = CreateWorkspaceAgentRequestSchema.safeParse(request);
      expect(result.success).toBe(true);
    });

    it('validates request with optional fields omitted', () => {
      const request = {
        workspaceId: 'ws-abc123',
        repository: 'owner/repo',
        branch: 'main',
      };
      const result = CreateWorkspaceAgentRequestSchema.safeParse(request);
      expect(result.success).toBe(true);
    });

    it('validates request with null optional fields', () => {
      const request = {
        workspaceId: 'ws-abc123',
        repository: 'owner/repo',
        branch: 'main',
        gitUserName: null,
        gitUserEmail: null,
        githubId: null,
      };
      const result = CreateWorkspaceAgentRequestSchema.safeParse(request);
      expect(result.success).toBe(true);
    });

    it('rejects request with empty workspaceId', () => {
      const request = {
        workspaceId: '',
        repository: 'owner/repo',
        branch: 'main',
      };
      const result = CreateWorkspaceAgentRequestSchema.safeParse(request);
      expect(result.success).toBe(false);
    });

    it('rejects request missing workspaceId', () => {
      const request = {
        repository: 'owner/repo',
        branch: 'main',
      };
      const result = CreateWorkspaceAgentRequestSchema.safeParse(request);
      expect(result.success).toBe(false);
    });
  });

  describe('POST /workspaces response', () => {
    it('validates a correct create workspace response (202)', () => {
      const response = {
        workspaceId: 'ws-abc123',
        status: 'creating',
      };
      const result = CreateWorkspaceAgentResponseSchema.safeParse(response);
      expect(result.success).toBe(true);
    });

    it('rejects response with wrong status', () => {
      const response = {
        workspaceId: 'ws-abc123',
        status: 'running',
      };
      const result = CreateWorkspaceAgentResponseSchema.safeParse(response);
      expect(result.success).toBe(false);
    });
  });

  describe('DELETE /workspaces/:id response', () => {
    it('validates a correct delete response', () => {
      const response = { success: true, physicalDeleted: true, ...deletionIdentity('ws') };
      const result = DeleteWorkspaceAgentResponseSchema.safeParse(response);
      expect(result.success).toBe(true);
    });

    it('rejects response without success field', () => {
      const response = { deleted: true };
      const result = DeleteWorkspaceAgentResponseSchema.safeParse(response);
      expect(result.success).toBe(false);
    });
  });

  describe('POST /workspaces/:id/agent-sessions request', () => {
    it('validates a correct create agent session request', () => {
      const request = {
        sessionId: 'sess-abc123',
        label: 'My Session',
      };
      const result = CreateAgentSessionAgentRequestSchema.safeParse(request);
      expect(result.success).toBe(true);
    });

    it('validates create request with project chat MCP server config', () => {
      const request = {
        sessionId: 'sess-abc123',
        label: 'My Session',
        chatSessionId: 'chat-abc123',
        projectId: 'proj-abc123',
        mcpServers: [
          {
            url: 'https://api.example.com/mcp',
            token: 'mcp-token',
          },
        ],
      };
      const result = CreateAgentSessionAgentRequestSchema.safeParse(request);
      expect(result.success).toBe(true);
    });

    it('validates request with null label', () => {
      const request = {
        sessionId: 'sess-abc123',
        label: null,
      };
      const result = CreateAgentSessionAgentRequestSchema.safeParse(request);
      expect(result.success).toBe(true);
    });

    it('rejects request with empty sessionId', () => {
      const request = {
        sessionId: '',
        label: 'My Session',
      };
      const result = CreateAgentSessionAgentRequestSchema.safeParse(request);
      expect(result.success).toBe(false);
    });
  });

  describe('Agent session response', () => {
    it('validates a complete agent session response', () => {
      const response = {
        id: 'sess-abc123',
        workspaceId: 'ws-abc123',
        status: 'running',
        label: 'My Session',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        stoppedAt: null,
        suspendedAt: null,
        errorMessage: null,
      };
      const result = AgentSessionResponseSchema.safeParse(response);
      expect(result.success).toBe(true);
    });

    it('validates a minimal agent session response', () => {
      const response = {
        id: 'sess-abc123',
        workspaceId: 'ws-abc123',
        status: 'running',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      };
      const result = AgentSessionResponseSchema.safeParse(response);
      expect(result.success).toBe(true);
    });
  });
});

// =============================================================================
// Schema Validation Tests: VM Agent -> Control Plane (Callbacks)
// =============================================================================

describe('Contract schemas: VM Agent -> Control Plane', () => {
  describe('POST /api/workspaces/:id/ready', () => {
    it('validates ready request with running status', () => {
      const request = { status: 'running' };
      const result = WorkspaceReadyRequestSchema.safeParse(request);
      expect(result.success).toBe(true);
    });

    it('validates ready request with recovery status', () => {
      const request = { status: 'recovery' };
      const result = WorkspaceReadyRequestSchema.safeParse(request);
      expect(result.success).toBe(true);
    });

    it('validates ready request with omitted status (defaults)', () => {
      const request = {};
      const result = WorkspaceReadyRequestSchema.safeParse(request);
      expect(result.success).toBe(true);
    });

    it('rejects ready request with invalid status', () => {
      const request = { status: 'error' };
      const result = WorkspaceReadyRequestSchema.safeParse(request);
      expect(result.success).toBe(false);
    });

    it('validates ready response (success)', () => {
      const response = { success: true };
      const result = WorkspaceReadyResponseSchema.safeParse(response);
      expect(result.success).toBe(true);
    });

    it('validates ready response (failure with reason)', () => {
      const response = { success: false, reason: 'workspace_not_running' };
      const result = WorkspaceReadyResponseSchema.safeParse(response);
      expect(result.success).toBe(true);
    });
  });

  describe('POST /api/workspaces/:id/provisioning-failed', () => {
    it('validates provisioning-failed request with error message', () => {
      const request = { errorMessage: 'devcontainer up failed' };
      const result = ProvisioningFailedRequestSchema.safeParse(request);
      expect(result.success).toBe(true);
    });

    it('validates provisioning-failed request without error message', () => {
      const request = {};
      const result = ProvisioningFailedRequestSchema.safeParse(request);
      expect(result.success).toBe(true);
    });

    it('validates provisioning-failed response (success)', () => {
      const response = { success: true };
      const result = ProvisioningFailedResponseSchema.safeParse(response);
      expect(result.success).toBe(true);
    });

    it('validates provisioning-failed response (failure with reason)', () => {
      const response = { success: false, reason: 'workspace_not_creating' };
      const result = ProvisioningFailedResponseSchema.safeParse(response);
      expect(result.success).toBe(true);
    });
  });

  describe('POST /api/workspaces/:id/messages', () => {
    it('validates a correct message batch request', () => {
      const request = {
        messages: [
          {
            messageId: 'msg-001',
            sessionId: 'sess-abc',
            role: 'user',
            content: 'Hello, world!',
            timestamp: '2024-01-01T00:00:00Z',
          },
          {
            messageId: 'msg-002',
            sessionId: 'sess-abc',
            role: 'assistant',
            content: 'Hi there!',
            toolMetadata: '{"tool":"bash","target":"ls","status":"success"}',
            timestamp: '2024-01-01T00:00:01Z',
          },
        ],
      };
      const result = PersistMessageBatchRequestSchema.safeParse(request);
      expect(result.success).toBe(true);
    });

    it('validates a single-message batch', () => {
      const request = {
        messages: [
          {
            messageId: 'msg-001',
            sessionId: 'sess-abc',
            role: 'system',
            content: 'System prompt',
            timestamp: '2024-01-01T00:00:00Z',
          },
        ],
      };
      const result = PersistMessageBatchRequestSchema.safeParse(request);
      expect(result.success).toBe(true);
    });

    it('rejects empty messages array', () => {
      const request = { messages: [] };
      const result = PersistMessageBatchRequestSchema.safeParse(request);
      expect(result.success).toBe(false);
    });

    it('rejects batch exceeding MAX_BATCH_SIZE', () => {
      const messages = Array.from({ length: MAX_BATCH_SIZE + 1 }, (_, i) => ({
        messageId: `msg-${i}`,
        sessionId: 'sess-abc',
        role: 'user' as const,
        content: `Message ${i}`,
        timestamp: '2024-01-01T00:00:00Z',
      }));
      const request = { messages };
      const result = PersistMessageBatchRequestSchema.safeParse(request);
      expect(result.success).toBe(false);
    });

    it('rejects message with invalid role', () => {
      const request = {
        messages: [
          {
            messageId: 'msg-001',
            sessionId: 'sess-abc',
            role: 'admin',
            content: 'Hello',
            timestamp: '2024-01-01T00:00:00Z',
          },
        ],
      };
      const result = PersistMessageBatchRequestSchema.safeParse(request);
      expect(result.success).toBe(false);
    });

    it('rejects message with empty content', () => {
      const request = {
        messages: [
          {
            messageId: 'msg-001',
            sessionId: 'sess-abc',
            role: 'user',
            content: '',
            timestamp: '2024-01-01T00:00:00Z',
          },
        ],
      };
      const result = PersistMessageBatchRequestSchema.safeParse(request);
      expect(result.success).toBe(false);
    });

    it('rejects message with missing messageId', () => {
      const request = {
        messages: [
          {
            sessionId: 'sess-abc',
            role: 'user',
            content: 'Hello',
            timestamp: '2024-01-01T00:00:00Z',
          },
        ],
      };
      const result = PersistMessageBatchRequestSchema.safeParse(request);
      expect(result.success).toBe(false);
    });

    it('validates message batch response', () => {
      const response = { persisted: 3, duplicates: 1 };
      const result = PersistMessageBatchResponseSchema.safeParse(response);
      expect(result.success).toBe(true);
    });

    it('rejects response with negative persisted count', () => {
      const response = { persisted: -1, duplicates: 0 };
      const result = PersistMessageBatchResponseSchema.safeParse(response);
      expect(result.success).toBe(false);
    });
  });
});

// =============================================================================
// Error Response Format Tests
// =============================================================================

describe('Standardized error response format', () => {
  it('validates error with just error field', () => {
    const response = { error: 'not found' };
    const result = ErrorResponseSchema.safeParse(response);
    expect(result.success).toBe(true);
  });

  it('validates error with error and message fields', () => {
    const response = { error: 'invalid_request', message: 'workspaceId is required' };
    const result = ErrorResponseSchema.safeParse(response);
    expect(result.success).toBe(true);
  });

  it('rejects error response without error field', () => {
    const response = { message: 'something went wrong' };
    const result = ErrorResponseSchema.safeParse(response);
    expect(result.success).toBe(false);
  });
});

// =============================================================================
// JWT Contract Tests
// =============================================================================

describe('JWT Token Contract', () => {
  describe('signCallbackToken', () => {
    it('produces a token with correct claims', async () => {
      const { signCallbackToken } = await import('../../src/services/jwt');
      const { jwtVerify, importSPKI } = await import('jose');

      const env = {
        DATABASE: D1_WITHOUT_CALLBACK_ROWS,
        JWT_PRIVATE_KEY: testPrivateKey,
        JWT_PUBLIC_KEY: testPublicKey,
        BASE_DOMAIN: 'example.com',
      } as any;

      const token = await signCallbackToken('ws-test-123', env, { callbackGeneration: null });
      expect(typeof token).toBe('string');

      // Verify and extract claims
      const publicKey = await importSPKI(testPublicKey, JWT_ALGORITHM);
      const { payload, protectedHeader } = await jwtVerify(token, publicKey, {
        issuer: 'https://api.example.com',
        audience: JWT_AUDIENCES.callback,
      });

      // Validate header
      expect(protectedHeader.alg).toBe(JWT_ALGORITHM);
      expect(protectedHeader.kid).toMatch(/^key-\d{4}-\d{2}$/);

      // Validate claims against schema
      const claimsResult = CallbackTokenClaimsSchema.safeParse(payload);
      expect(claimsResult.success).toBe(true);

      // Validate specific claim values
      expect(payload.workspace).toBe('ws-test-123');
      expect(payload.type).toBe('callback');
      expect(payload.scope).toBe('workspace');
      expect(payload.sub).toBe('ws-test-123');
      expect(payload.aud).toBe(JWT_AUDIENCES.callback);
      expect(payload.iss).toBe('https://api.example.com');
      expect(typeof payload.exp).toBe('number');
      expect(typeof payload.iat).toBe('number');

      // Token should expire in the future (default 24h)
      const expiry = (payload.exp as number) - (payload.iat as number);
      expect(expiry).toBeGreaterThan(0);
      expect(expiry).toBeLessThanOrEqual(24 * 60 * 60 + 1);
    });
  });

  describe('signNodeCallbackToken', () => {
    it('produces a node-scoped token with correct claims', async () => {
      const { signNodeCallbackToken } = await import('../../src/services/jwt');
      const { jwtVerify, importSPKI } = await import('jose');

      const env = {
        DATABASE: D1_WITHOUT_CALLBACK_ROWS,
        JWT_PRIVATE_KEY: testPrivateKey,
        JWT_PUBLIC_KEY: testPublicKey,
        BASE_DOMAIN: 'example.com',
      } as any;

      const token = await signNodeCallbackToken('node-abc-123', env, { callbackGeneration: null });
      expect(typeof token).toBe('string');

      const publicKey = await importSPKI(testPublicKey, JWT_ALGORITHM);
      const { payload } = await jwtVerify(token, publicKey, {
        issuer: 'https://api.example.com',
        audience: JWT_AUDIENCES.callback,
      });

      const claimsResult = CallbackTokenClaimsSchema.safeParse(payload);
      expect(claimsResult.success).toBe(true);

      expect(payload.workspace).toBe('node-abc-123');
      expect(payload.type).toBe('callback');
      expect(payload.scope).toBe('node');
      expect(payload.sub).toBe('node-abc-123');
      expect(payload.aud).toBe(JWT_AUDIENCES.callback);
    });
  });

  describe('verifyCallbackToken returns scope', () => {
    it('returns scope: workspace for workspace-scoped tokens', async () => {
      const { signCallbackToken, verifyCallbackToken } = await import('../../src/services/jwt');

      const env = {
        DATABASE: D1_WITHOUT_CALLBACK_ROWS,
        JWT_PRIVATE_KEY: testPrivateKey,
        JWT_PUBLIC_KEY: testPublicKey,
        BASE_DOMAIN: 'example.com',
      } as any;

      const token = await signCallbackToken('ws-scope-test', env, { callbackGeneration: null });
      const payload = await verifyCallbackToken(token, env);

      expect(payload.workspace).toBe('ws-scope-test');
      expect(payload.scope).toBe('workspace');
    });

    it('returns scope: node for node-scoped tokens', async () => {
      const { signNodeCallbackToken, verifyCallbackToken } = await import('../../src/services/jwt');

      const env = {
        DATABASE: D1_WITHOUT_CALLBACK_ROWS,
        JWT_PRIVATE_KEY: testPrivateKey,
        JWT_PUBLIC_KEY: testPublicKey,
        BASE_DOMAIN: 'example.com',
      } as any;

      const token = await signNodeCallbackToken('node-scope-test', env, {
        callbackGeneration: null,
      });
      const payload = await verifyCallbackToken(token, env);

      expect(payload.workspace).toBe('node-scope-test');
      expect(payload.scope).toBe('node');
    });

    it('rejects legacy tokens with no scope claim, with or without an expected scope', async () => {
      const { SignJWT, importPKCS8 } = await import('jose');
      const { verifyCallbackToken } = await import('../../src/services/jwt');

      const privateKey = await importPKCS8(testPrivateKey, JWT_ALGORITHM);
      const legacyToken = await new SignJWT({
        workspace: 'ws-legacy',
        type: 'callback',
        // No scope claim — simulates pre-scoping token
      })
        .setProtectedHeader({ alg: JWT_ALGORITHM, kid: 'key-2024-01' })
        .setIssuer('https://api.example.com')
        .setSubject('ws-legacy')
        .setAudience(JWT_AUDIENCES.callback)
        .setExpirationTime(new Date(Date.now() + 86400000))
        .setIssuedAt()
        .sign(privateKey);

      const env = {
        DATABASE: D1_WITHOUT_CALLBACK_ROWS,
        JWT_PUBLIC_KEY: testPublicKey,
        BASE_DOMAIN: 'example.com',
      } as any;

      await expect(verifyCallbackToken(legacyToken, env)).rejects.toMatchObject({
        statusCode: 401,
        message: 'Missing token scope claim',
      });
      await expect(
        verifyCallbackToken(legacyToken, env, { expectedScope: 'workspace' })
      ).rejects.toMatchObject({ statusCode: 401 });
    });

    it('rejects a correctly scoped token that carries no issue time', async () => {
      const { SignJWT, importPKCS8 } = await import('jose');
      const { verifyCallbackToken } = await import('../../src/services/jwt');

      const privateKey = await importPKCS8(testPrivateKey, JWT_ALGORITHM);
      const noIatToken = await new SignJWT({
        workspace: 'ws-1',
        type: 'callback',
        scope: 'workspace',
      })
        .setProtectedHeader({ alg: JWT_ALGORITHM, kid: 'key-2024-01' })
        .setIssuer('https://api.example.com')
        .setSubject('ws-1')
        .setAudience(JWT_AUDIENCES.callback)
        .setExpirationTime(new Date(Date.now() + 86400000))
        .sign(privateKey);
      const env = {
        JWT_PUBLIC_KEY: testPublicKey,
        BASE_DOMAIN: 'example.com',
        DATABASE: D1_WITHOUT_CALLBACK_ROWS,
      } as any;

      await expect(verifyCallbackToken(noIatToken, env)).rejects.toMatchObject({
        statusCode: 401,
        message: 'Missing token issue time',
      });
    });
  });

  describe('verifyWorkspaceConnectionToken', () => {
    it('verifies workspace connection token workspace and subject claims', async () => {
      const { signWorkspaceConnectionToken, verifyWorkspaceConnectionToken } =
        await import('../../src/services/jwt');

      const env = {
        DATABASE: D1_WITHOUT_CALLBACK_ROWS,
        JWT_PRIVATE_KEY: testPrivateKey,
        JWT_PUBLIC_KEY: testPublicKey,
        BASE_DOMAIN: 'example.com',
      } as any;

      const { token } = await signWorkspaceConnectionToken('user-terminal', 'ws-terminal', env);
      const payload = await verifyWorkspaceConnectionToken(token, env);

      // Old running agents validate this audience: the rename must preserve the wire contract.
      expect(decodeJwt(token).aud).toBe('workspace-terminal');
      expect(payload.workspace).toBe('ws-terminal');
      expect(payload.subject).toBe('user-terminal');
    });

    it('rejects callback tokens as workspace connection tokens', async () => {
      const { signCallbackToken, verifyWorkspaceConnectionToken } =
        await import('../../src/services/jwt');

      const env = {
        DATABASE: D1_WITHOUT_CALLBACK_ROWS,
        JWT_PRIVATE_KEY: testPrivateKey,
        JWT_PUBLIC_KEY: testPublicKey,
        BASE_DOMAIN: 'example.com',
      } as any;

      const token = await signCallbackToken('ws-terminal', env, { callbackGeneration: null });

      await expect(verifyWorkspaceConnectionToken(token, env)).rejects.toThrow();
    });
  });

  describe('signNodeManagementToken', () => {
    it('produces a token with correct claims for workspace-scoped request', async () => {
      const { signNodeManagementToken } = await import('../../src/services/jwt');
      const { jwtVerify, importSPKI } = await import('jose');

      const env = {
        DATABASE: D1_WITHOUT_CALLBACK_ROWS,
        JWT_PRIVATE_KEY: testPrivateKey,
        JWT_PUBLIC_KEY: testPublicKey,
        BASE_DOMAIN: 'example.com',
      } as any;

      const { token, expiresAt } = await signNodeManagementToken(
        'user-123',
        'node-abc',
        'ws-xyz',
        env
      );
      expect(typeof token).toBe('string');
      expect(typeof expiresAt).toBe('string');

      const publicKey = await importSPKI(testPublicKey, JWT_ALGORITHM);
      const { payload, protectedHeader } = await jwtVerify(token, publicKey, {
        issuer: 'https://api.example.com',
        audience: JWT_AUDIENCES.nodeManagement,
      });

      expect(protectedHeader.alg).toBe(JWT_ALGORITHM);

      const claimsResult = NodeManagementTokenClaimsSchema.safeParse(payload);
      expect(claimsResult.success).toBe(true);

      expect(payload.type).toBe('node-management');
      expect(payload.node).toBe('node-abc');
      expect(payload.workspace).toBe('ws-xyz');
      expect(payload.sub).toBe('user-123');
      expect(payload.aud).toBe(JWT_AUDIENCES.nodeManagement);
    });

    it('produces a token without workspace claim when null', async () => {
      const { signNodeManagementToken } = await import('../../src/services/jwt');
      const { jwtVerify, importSPKI } = await import('jose');

      const env = {
        DATABASE: D1_WITHOUT_CALLBACK_ROWS,
        JWT_PRIVATE_KEY: testPrivateKey,
        JWT_PUBLIC_KEY: testPublicKey,
        BASE_DOMAIN: 'example.com',
      } as any;

      const { token } = await signNodeManagementToken('user-123', 'node-abc', null, env);

      const publicKey = await importSPKI(testPublicKey, JWT_ALGORITHM);
      const { payload } = await jwtVerify(token, publicKey, {
        issuer: 'https://api.example.com',
        audience: JWT_AUDIENCES.nodeManagement,
      });

      expect(payload.type).toBe('node-management');
      expect(payload.node).toBe('node-abc');
      expect(payload.workspace).toBeUndefined();
    });
  });

  describe('verifyCallbackToken', () => {
    it('verifies a valid callback token', async () => {
      const { signCallbackToken, verifyCallbackToken } = await import('../../src/services/jwt');

      const env = {
        DATABASE: D1_WITHOUT_CALLBACK_ROWS,
        JWT_PRIVATE_KEY: testPrivateKey,
        JWT_PUBLIC_KEY: testPublicKey,
        BASE_DOMAIN: 'example.com',
      } as any;

      const token = await signCallbackToken('ws-verify-test', env, { callbackGeneration: null });
      const payload = await verifyCallbackToken(token, env);

      expect(payload.workspace).toBe('ws-verify-test');
      expect(payload.type).toBe('callback');
      expect(payload.scope).toBe('workspace');
    });

    it('rejects an expired callback token', async () => {
      const { SignJWT, importPKCS8 } = await import('jose');
      const { verifyCallbackToken } = await import('../../src/services/jwt');

      const privateKey = await importPKCS8(testPrivateKey, JWT_ALGORITHM);

      const expiredToken = await new SignJWT({
        workspace: 'ws-expired',
        type: 'callback',
      })
        .setProtectedHeader({ alg: JWT_ALGORITHM, kid: 'key-2024-01' })
        .setIssuer('https://api.example.com')
        .setSubject('ws-expired')
        .setAudience(JWT_AUDIENCES.callback)
        .setExpirationTime(new Date(Date.now() - 60_000))
        .setIssuedAt(new Date(Date.now() - 120_000))
        .sign(privateKey);

      const env = {
        DATABASE: D1_WITHOUT_CALLBACK_ROWS,
        JWT_PRIVATE_KEY: testPrivateKey,
        JWT_PUBLIC_KEY: testPublicKey,
        BASE_DOMAIN: 'example.com',
      } as any;

      await expect(verifyCallbackToken(expiredToken, env)).rejects.toThrow();
    });

    it('does not convert callback public-key import failures into token 401s', async () => {
      const { AppError } = await import('../../src/middleware/error');
      const { verifyCallbackToken } = await import('../../src/services/jwt');

      let thrown: unknown;
      try {
        await verifyCallbackToken('malformed-token', {
          JWT_PUBLIC_KEY: 'not a pem public key',
          BASE_DOMAIN: 'example.com',
        } as any);
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeTruthy();
      expect(thrown).not.toBeInstanceOf(AppError);
      expect((thrown as { statusCode?: number }).statusCode).not.toBe(401);
    });

    it('rejects a token with wrong audience', async () => {
      const { SignJWT, importPKCS8 } = await import('jose');
      const { verifyCallbackToken } = await import('../../src/services/jwt');

      const privateKey = await importPKCS8(testPrivateKey, JWT_ALGORITHM);

      const wrongAudienceToken = await new SignJWT({
        workspace: 'ws-wrong-aud',
        type: 'callback',
      })
        .setProtectedHeader({ alg: JWT_ALGORITHM, kid: 'key-2024-01' })
        .setIssuer('https://api.example.com')
        .setSubject('ws-wrong-aud')
        .setAudience(JWT_AUDIENCES.workspaceConnection)
        .setExpirationTime('1h')
        .setIssuedAt()
        .sign(privateKey);

      const env = {
        DATABASE: D1_WITHOUT_CALLBACK_ROWS,
        JWT_PRIVATE_KEY: testPrivateKey,
        JWT_PUBLIC_KEY: testPublicKey,
        BASE_DOMAIN: 'example.com',
      } as any;

      await expect(verifyCallbackToken(wrongAudienceToken, env)).rejects.toThrow();
    });

    it('rejects a token with wrong type claim', async () => {
      const { SignJWT, importPKCS8 } = await import('jose');
      const { verifyCallbackToken } = await import('../../src/services/jwt');

      const privateKey = await importPKCS8(testPrivateKey, JWT_ALGORITHM);

      const wrongTypeToken = await new SignJWT({
        workspace: 'ws-wrong-type',
        type: 'terminal',
      })
        .setProtectedHeader({ alg: JWT_ALGORITHM, kid: 'key-2024-01' })
        .setIssuer('https://api.example.com')
        .setSubject('ws-wrong-type')
        .setAudience(JWT_AUDIENCES.callback)
        .setExpirationTime('1h')
        .setIssuedAt()
        .sign(privateKey);

      const env = {
        DATABASE: D1_WITHOUT_CALLBACK_ROWS,
        JWT_PRIVATE_KEY: testPrivateKey,
        JWT_PUBLIC_KEY: testPublicKey,
        BASE_DOMAIN: 'example.com',
      } as any;

      await expect(verifyCallbackToken(wrongTypeToken, env)).rejects.toThrow('Invalid token type');
    });

    it('rejects a token missing workspace claim', async () => {
      const { SignJWT, importPKCS8 } = await import('jose');
      const { verifyCallbackToken } = await import('../../src/services/jwt');

      const privateKey = await importPKCS8(testPrivateKey, JWT_ALGORITHM);

      const noWorkspaceToken = await new SignJWT({
        type: 'callback',
      })
        .setProtectedHeader({ alg: JWT_ALGORITHM, kid: 'key-2024-01' })
        .setIssuer('https://api.example.com')
        .setSubject('some-subject')
        .setAudience(JWT_AUDIENCES.callback)
        .setExpirationTime('1h')
        .setIssuedAt()
        .sign(privateKey);

      const env = {
        DATABASE: D1_WITHOUT_CALLBACK_ROWS,
        JWT_PRIVATE_KEY: testPrivateKey,
        JWT_PUBLIC_KEY: testPublicKey,
        BASE_DOMAIN: 'example.com',
      } as any;

      await expect(verifyCallbackToken(noWorkspaceToken, env)).rejects.toThrow(
        'Missing workspace claim'
      );
    });
  });
});

// =============================================================================
// Node Agent Client Function Contract Tests
// =============================================================================

describe('Node Agent client functions send correct payloads', () => {
  beforeEach(() => {
    fetchWithTimeoutMock.mockReset();
  });

  it('createWorkspaceOnNode sends correct JSON body', async () => {
    fetchWithTimeoutMock.mockResolvedValue(
      new Response(JSON.stringify({ workspaceId: 'ws-test', status: 'creating' }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await createWorkspaceOnNode('node-abc', makeNodeAgentTestEnv(), 'user-123', {
      workspaceId: 'ws-test',
      repository: 'owner/repo',
      branch: 'main',
      callbackToken: 'cb-token',
      projectId: 'project-1',
      taskId: 'task-1',
      gitUserName: 'Test User',
      gitUserEmail: 'test@example.com',
      githubId: '42',
    });

    const [capturedUrl, capturedInit] = fetchWithTimeoutMock.mock.calls[0] as [string, RequestInit];
    const capturedHeaders = new Headers(capturedInit.headers);

    // Verify URL
    expect(capturedUrl).toContain('/workspaces');
    expect(capturedUrl).toContain('node-abc.vm.example.com');

    // Verify body shape matches contract
    const parsedBody = JSON.parse(capturedInit.body as string);
    const result = CreateWorkspaceAgentRequestSchema.safeParse(parsedBody);
    expect(result.success).toBe(true);
    expect(parsedBody.workspaceId).toBe('ws-test');
    expect(parsedBody.repository).toBe('owner/repo');
    expect(parsedBody.branch).toBe('main');
    expect(parsedBody.callbackToken).toBe('cb-token');
    expect(parsedBody.projectId).toBe('project-1');
    expect(parsedBody.taskId).toBe('task-1');

    // Verify auth header
    expect(capturedHeaders.get('Authorization')).toMatch(/^Bearer ey/);
    expect(capturedHeaders.get('Content-Type')).toBe('application/json');
  });

  it('deleteWorkspaceOnNode sends DELETE with correct path', async () => {
    fetchWithTimeoutMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          physicalDeleted: true,
          ...deletionIdentity('ws-delete-me'),
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      )
    );

    await deleteWorkspaceOnNode('node-abc', 'ws-delete-me', makeNodeAgentTestEnv(), 'user-123', {
      deletionMode: 'explicit',
      identity: deletionIdentity('ws-delete-me'),
    });

    const [capturedUrl, capturedInit] = fetchWithTimeoutMock.mock.calls[0] as [string, RequestInit];
    expect(capturedInit.method).toBe('DELETE');
    expect(capturedUrl).toContain('/workspaces/ws-delete-me/physical-deletion');
  });

  it.each([
    { success: true },
    { physicalDeleted: false, ...deletionIdentity('ws-test') },
    { physicalDeleted: true, ...deletionIdentity('ws-test'), workspaceGeneration: 'old' },
    { physicalDeleted: true, ...deletionIdentity('ws-test'), nodeRuntimeIncarnationId: 'old' },
  ])('rejects legacy or mismatched physical deletion proof: %j', async (body) => {
    fetchWithTimeoutMock.mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));
    await expect(
      deleteWorkspaceOnNode('node-abc', 'ws-test', makeNodeAgentTestEnv(), 'user-123', {
        deletionMode: 'explicit',
        identity: deletionIdentity('ws-test'),
      })
    ).rejects.toThrow('exact workspace incarnation');
  });

  it('createAgentSessionOnNode sends correct JSON body', async () => {
    fetchWithTimeoutMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'sess-new',
          workspaceId: 'ws-test',
          status: 'running',
          createdAt: '2024-01-01T00:00:00Z',
          updatedAt: '2024-01-01T00:00:00Z',
        }),
        {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        }
      )
    );

    await createAgentSessionOnNode(
      'node-abc',
      'ws-test',
      'sess-new',
      'Test Session',
      makeNodeAgentTestEnv(),
      'user-123',
      'chat-123',
      'proj-123',
      [{ url: 'https://api.example.com/mcp', token: 'mcp-token', name: 'sam-mcp' }]
    );

    const [, capturedInit] = fetchWithTimeoutMock.mock.calls[0] as [string, RequestInit];
    const parsedBody = JSON.parse(capturedInit.body as string);
    const result = CreateAgentSessionAgentRequestSchema.safeParse(parsedBody);
    expect(result.success).toBe(true);
    expect(parsedBody.sessionId).toBe('sess-new');
    expect(parsedBody.label).toBe('Test Session');
    expect(parsedBody.chatSessionId).toBe('chat-123');
    expect(parsedBody.projectId).toBe('proj-123');
    expect(parsedBody.mcpServers).toEqual([
      { url: 'https://api.example.com/mcp', token: 'mcp-token', name: 'sam-mcp' },
    ]);
  });

  it('sends conversation URL capability on a manually created session only with verified task mode', async () => {
    fetchWithTimeoutMock.mockImplementation(async () => new Response('{}', { status: 201 }));
    const env = {
      ...makeNodeAgentTestEnv(),
      ACP_INTERACTIONS_ENABLED: 'true',
      ACP_INTERACTION_URLS_ENABLED: 'true',
    };
    await createAgentSessionOnNode(
      'node-abc',
      'ws-test',
      'sess-manual',
      null,
      env,
      'user-123',
      'chat-123',
      'proj-123',
      undefined,
      undefined,
      'conversation'
    );

    const [, capturedInit] = fetchWithTimeoutMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(capturedInit.body as string);
    expect(CreateAgentSessionAgentRequestSchema.safeParse(body).success).toBe(true);
    expect(body.acpInteractions).toMatchObject({ enabled: true, urlsEnabled: true });

    fetchWithTimeoutMock.mockClear();
    await createAgentSessionOnNode(
      'node-abc',
      'ws-test',
      'sess-no-task',
      null,
      env,
      'user-123',
      'chat-123',
      'proj-123'
    );
    const [, noTaskInit] = fetchWithTimeoutMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(noTaskInit.body as string)).not.toHaveProperty('acpInteractions');
  });

  it('createAgentSessionOnNode serializes N MCP servers and omits absent names', async () => {
    fetchWithTimeoutMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'sess-multi',
          workspaceId: 'ws-test',
          status: 'running',
          createdAt: '2024-01-01T00:00:00Z',
          updatedAt: '2024-01-01T00:00:00Z',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      )
    );

    await createAgentSessionOnNode(
      'node-abc',
      'ws-test',
      'sess-multi',
      null,
      makeNodeAgentTestEnv(),
      'user-123',
      'chat-123',
      'proj-123',
      [
        { url: 'https://api.example.com/mcp', token: 'sam-token', name: 'sam-mcp' },
        { url: 'https://mcp.zapier.com/x', token: 'zap-token', name: 'zapier' },
        // No auth (pre-signed URL) — empty token, which every harness reads as "no auth".
        { url: 'https://presigned.example/mcp', token: '', name: 'composio' },
        // No name — an entry the vm-agent must positionally name for backwards compat.
        { url: 'https://legacy.example/mcp', token: 'legacy-token' },
      ]
    );

    const [, capturedInit] = fetchWithTimeoutMock.mock.calls[0] as [string, RequestInit];
    const parsedBody = JSON.parse(capturedInit.body as string);
    expect(CreateAgentSessionAgentRequestSchema.safeParse(parsedBody).success).toBe(true);
    expect(parsedBody.mcpServers).toEqual([
      { url: 'https://api.example.com/mcp', token: 'sam-token', name: 'sam-mcp' },
      { url: 'https://mcp.zapier.com/x', token: 'zap-token', name: 'zapier' },
      { url: 'https://presigned.example/mcp', token: '', name: 'composio' },
      { url: 'https://legacy.example/mcp', token: 'legacy-token' },
    ]);
  });

  it('createAgentSessionOnNode sends custom headers exactly as the shared wire fixture', async () => {
    // The same fixture is posted to the real vm-agent handler in
    // packages/vm-agent/internal/server/mcp_servers_wire_test.go, so the two sides cannot drift.
    const wire = JSON.parse(
      readFileSync(
        new URL(
          '../../../../packages/shared/src/fixtures/mcp-server-entry-wire.json',
          import.meta.url
        ),
        'utf8'
      )
    ) as { mcpServers: unknown[] };
    fetchWithTimeoutMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'sess-headers',
          workspaceId: 'ws-test',
          status: 'running',
          createdAt: '2024-01-01T00:00:00Z',
          updatedAt: '2024-01-01T00:00:00Z',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      )
    );

    await createAgentSessionOnNode(
      'node-abc',
      'ws-test',
      'sess-headers',
      null,
      makeNodeAgentTestEnv(),
      'user-123',
      'chat-123',
      'proj-123',
      [
        { url: 'https://api.example.com/mcp', token: 'sam-token', name: 'sam-mcp' },
        {
          url: 'https://backend.composio.dev/v3/mcp/server-1',
          token: '',
          name: 'composio',
          headers: [
            { name: 'x-api-key', value: 'ak_fixture_key' },
            { name: 'X-Org_Id', value: 'org-42' },
          ],
        },
        // An empty list is omitted, so the entry stays byte-identical to an older control plane's.
        { url: 'https://mcp.zapier.com/x', token: 'zap-token', name: 'zapier', headers: [] },
      ]
    );

    const [, capturedInit] = fetchWithTimeoutMock.mock.calls[0] as [string, RequestInit];
    const parsedBody = JSON.parse(capturedInit.body as string);
    expect(CreateAgentSessionAgentRequestSchema.safeParse(parsedBody).success).toBe(true);
    expect(parsedBody.mcpServers).toEqual(wire.mcpServers);
    expect(parsedBody.mcpServers[0]).not.toHaveProperty('headers');
    expect(parsedBody.mcpServers[2]).not.toHaveProperty('headers');
  });

  it('node agent request throws on non-ok response', async () => {
    fetchWithTimeoutMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'workspace not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(
      deleteWorkspaceOnNode('node-abc', 'ws-missing', makeNodeAgentTestEnv(), 'user-123', {
        deletionMode: 'explicit',
        identity: deletionIdentity('ws-missing'),
      })
    ).rejects.toThrow('Node Agent request failed: 404');
  });

  it('node agent request detects Worker loop-back 404 and provides clear error', async () => {
    // Simulate the API Worker's own 404 response (loop-back via wildcard DNS)
    fetchWithTimeoutMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'NOT_FOUND', message: 'Endpoint not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(
      deleteWorkspaceOnNode('node-abc', 'ws-test', makeNodeAgentTestEnv(), 'user-123', {
        deletionMode: 'explicit',
        identity: deletionIdentity('ws-test'),
      })
    ).rejects.toThrow('Node Agent unreachable: DNS record for node-abc.vm may be missing');
  });

  it('node agent request throws on timeout', async () => {
    fetchWithTimeoutMock.mockRejectedValue(
      new Error(
        'Request timed out after 30000ms: https://node-abc.vm.example.com:8443/workspaces/ws-test'
      )
    );

    await expect(
      deleteWorkspaceOnNode('node-abc', 'ws-test', makeNodeAgentTestEnv(), 'user-123', {
        deletionMode: 'explicit',
        identity: deletionIdentity('ws-test'),
      })
    ).rejects.toThrow('Request timed out');
  });

  it('classifies a runtime-recovery error body into a typed NodeAgentRequestError', async () => {
    fetchWithTimeoutMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'RUNTIME_RECOVERING' }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(
      deleteWorkspaceOnNode('node-abc', 'ws-test', makeNodeAgentTestEnv(), 'user-123', {
        deletionMode: 'explicit',
        identity: deletionIdentity('ws-test'),
      })
    ).rejects.toMatchObject({
      statusCode: 503,
      error: 'RUNTIME_RECOVERING',
      message: 'Instant session interrupted; restoring the last safe checkpoint.',
    });
  });

  it('never throws while probing a non-JSON error body — falls back to the generic error', async () => {
    // Regression guard for the recovery-payload probe: `JSON.parse(body)`
    // used to be blindly cast (`as { error?: unknown; message?: unknown }`).
    // A garbage body must still fall through to the existing generic
    // "Node Agent request failed" handling, not throw from inside the probe.
    fetchWithTimeoutMock.mockResolvedValue(
      new Response('<html>upstream gateway error</html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      })
    );

    await expect(
      deleteWorkspaceOnNode('node-abc', 'ws-test', makeNodeAgentTestEnv(), 'user-123', {
        deletionMode: 'explicit',
        identity: deletionIdentity('ws-test'),
      })
    ).rejects.toThrow('Node Agent request failed: 502');
  });

  it('never throws while probing a JSON array error body — falls back to the generic error', async () => {
    // Arrays are typeof 'object' in JS; the probe must not mistake one for a
    // valid { error, message } record and must still fall back cleanly.
    fetchWithTimeoutMock.mockResolvedValue(
      new Response(JSON.stringify(['unexpected', 'shape']), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(
      deleteWorkspaceOnNode('node-abc', 'ws-test', makeNodeAgentTestEnv(), 'user-123', {
        deletionMode: 'explicit',
        identity: deletionIdentity('ws-test'),
      })
    ).rejects.toThrow('Node Agent request failed: 500');
  });
});
