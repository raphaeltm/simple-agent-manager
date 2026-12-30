import { Container } from '@cloudflare/containers';
/**
 * Vertical slice for idea 01M3JFFC8R6J1YE0HX0J3PS4TN: an Instant (cf-container)
 * session that slept must wake when the user sends a follow-up.
 *
 * Real: the D1 lifecycle rows (SQLite), both sleep writers — the container's own idle
 * trigger (`VmAgentContainer.onActivityExpired` → `persistRuntimeSleeping`) and
 * `sleepWorkspaceSession`, which the scheduled sweep and the Sleep button call — the
 * snapshot lifecycle, ProjectData's durable delivery alarm and inbox (on ProjectData's
 * own migrated SQLite), the delivery adapter and its target resolver, the node-agent
 * transport, and the container Durable Object's in-place wake (`ensureAwake` →
 * `loadRuntimeRecoveryContext` → `persistRuntimeRecovering` → restore →
 * `persistRuntimeRecovered`).
 *
 * Substituted: the vm-agent process inside the container, R2, token signing, and the
 * ProjectData RPC hop — whose session transitions still run ProjectData's real
 * functions against the same SQLite.
 */
import * as attention from '@simple-agent-manager/project-data/internal/do/attention';
import { processPromptDeliveryAlarm } from '@simple-agent-manager/project-data/internal/do/durability-foundation';
import { freshStartQueuedPrompt } from '@simple-agent-manager/project-data/internal/do/fresh-start-queued-prompt';
import * as mailbox from '@simple-agent-manager/project-data/internal/do/mailbox';
import { runMigrations } from '@simple-agent-manager/project-data/internal/do/migrations';
import {
  acceptPromptDelivery,
  nudgePromptDeliveriesForTarget,
} from '@simple-agent-manager/project-data/internal/do/prompt-delivery';
import { cancelUnissuedSessionPrompts } from '@simple-agent-manager/project-data/internal/do/prompt-delivery-cancellation';
import { resolveSessionAccess } from '@simple-agent-manager/project-data/internal/do/session-access';
import { getSession } from '@simple-agent-manager/project-data/internal/do/session-reads';
import {
  applySessionWakeReady,
  isSessionWakeReadyCurrent,
  type SessionWakeReadyInput,
} from '@simple-agent-manager/project-data/internal/do/session-wake-ready';
import * as sessions from '@simple-agent-manager/project-data/internal/do/sessions';
import {
  buildVmPromptDeliveryCapabilitiesPath,
  type VmPromptDeliveryReceipt,
} from '@simple-agent-manager/shared';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import {
  DEFAULT_CF_CONTAINER_RECOVERY_MAX_ATTEMPTS,
  VmAgentContainer,
} from '../../src/durable-objects/vm-agent-container';
import { persistRuntimeRecoveryFailed } from '../../src/durable-objects/vm-agent-container-recovery-failure';
import type { Env } from '../../src/env';
import { AppError } from '../../src/middleware/error';
import { chatRoutes } from '../../src/routes/chat';
import { nodeLifecycleRoutes } from '../../src/routes/node-lifecycle';
import { crudRoutes } from '../../src/routes/tasks/crud';
import { agentSessionSuspendResumeRoutes } from '../../src/routes/workspaces/agent-session-suspend-resume';
import { agentSessionRoutes } from '../../src/routes/workspaces/agent-sessions';
import { crudRoutes as workspaceCrudRoutes } from '../../src/routes/workspaces/crud';
import { lifecycleRoutes } from '../../src/routes/workspaces/lifecycle';
import { emptyResult, resolveCleanupConfig } from '../../src/scheduled/node-cleanup/shared';
import { sweepStaleStoppedWorkspaces } from '../../src/scheduled/node-cleanup/workspace-phases';
import { runSessionSleepLifecycleRepair } from '../../src/scheduled/session-sleep-lifecycle-repair';
import { assertCallbackCredentialGenerationCurrent } from '../../src/services/callback-token-generation';
import { storeMcpToken, validateMcpToken } from '../../src/services/mcp-token';
import { validateActiveWorkspaceMcpToken } from '../../src/services/mcp-token-lifecycle';
import { resolveSessionRuntimeContract } from '../../src/services/session-runtime-contract';
import { sleepWorkspaceSession } from '../../src/services/session-sleep-execution';
import {
  endSessionSleepEpisodeBlocked,
  runSessionSleepFallback,
} from '../../src/services/session-sleep-fallback';
import {
  runSessionSleepRequest,
  type SessionSleepRequest,
} from '../../src/services/session-sleep-request';
import {
  completeSessionSnapshot,
  prepareSessionSnapshot,
  type SessionSnapshotManifest,
} from '../../src/services/session-snapshots';
import { markVmAgentContainerActiveWorkEndedBestEffort } from '../../src/services/vm-agent-container';
import { resolveVmPromptDeliveryTarget } from '../../src/services/vm-prompt-delivery-target';
import { applySqliteMigration, createAllSchemaTables, createSqliteD1 } from '../helpers/sqlite-d1';
import {
  acceptedPromptResponse,
  missingPromptReceipt,
  versionedPromptCapabilities,
} from '../helpers/vm-prompt-delivery-fixtures';
import { createSqlStorage } from '../unit/durable-objects/sql-storage-test-utils';

const projectData = vi.hoisted(() => ({ sql: null as SqlStorage | null, idleSince: 0 }));

function projectDataSql(): SqlStorage {
  if (!projectData.sql) throw new Error('ProjectData SQLite is not initialised');
  return projectData.sql;
}

// Only the ProjectData calls these flows make; any other call fails loudly.
vi.mock('../../src/services/project-data', () => ({
  getSession: async (_env: unknown, _projectId: string, sessionId: string) =>
    getSession(projectDataSql(), sessionId),
  acceptPromptDelivery: async (
    _env: unknown,
    _projectId: string,
    input: Parameters<typeof acceptPromptDelivery>[2]
  ) => acceptPromptDelivery(projectDataSql(), {}, input),
  persistMessage: async (
    _env: unknown,
    _projectId: string,
    sessionId: string,
    role: string,
    content: string,
    _metadata: unknown,
    messageId: string
  ) => {
    projectDataSql().exec(
      `INSERT OR IGNORE INTO chat_messages (id, session_id, role, content, created_at, sequence)
       VALUES (?, ?, ?, ?, ?, 0)`,
      messageId,
      sessionId,
      role,
      content,
      Date.now()
    );
    return messageId;
  },
  // Session-writer checks resolve against the real grant rows, as the ProjectData RPC does.
  getSessionAccess: async (
    _env: unknown,
    _projectId: string,
    sessionId: string,
    userId: string
  ) => {
    const access = resolveSessionAccess(projectDataSql(), sessionId, userId);
    return { session: access.found ? getSession(projectDataSql(), sessionId) : null, access };
  },
  sleepSession: async (_env: unknown, _projectId: string, sessionId: string) =>
    sessions.sleepSession(projectDataSql(), sessionId),
  // The ProjectData read a wake's fresh start uses to carry the person's queued message.
  getFreshStartQueuedPrompt: async (_env: unknown, _projectId: string, sessionId: string) =>
    freshStartQueuedPrompt(projectDataSql(), sessionId, Date.now()),
  wakeSession: async (
    _env: unknown,
    _projectId: string,
    sessionId: string,
    workspaceId: string,
    taskId: string
  ) => sessions.wakeSession(projectDataSql(), sessionId, workspaceId, taskId),
  // The agent handed control back and nothing it started is still running.
  getSessionState: async () => ({ activity: 'idle', activityAt: projectData.idleSince }),
  getAcpSession: async () => null,
  cancelUnissuedSessionPrompts: async (
    _env: unknown,
    projectId: string,
    sessionId: string,
    taskId: string
  ) => cancelUnissuedSessionPrompts(projectDataSql(), sessionId, taskId, projectId),
  linkSessionToTask: async (_env: unknown, _projectId: string, sessionId: string, taskId: string) =>
    sessions.linkSessionToTask(projectDataSql(), sessionId, taskId),
  // The stop and cancel routes, and the teardown behind the stop route.
  stopSession: async (
    _env: unknown,
    _projectId: string,
    sessionId: string,
    options?: { guard?: { taskId: string } }
  ) => sessions.stopSession(projectDataSql(), sessionId, options?.guard) !== null,
  recordSessionTurnEnd: async () => {},
  recordActivityEvent: async () => {},
  // An exhausted recovery ends the agent's own record, best effort, after the rows these tests read.
  transitionAcpSession: async () => {},
  failSession: async (_env: unknown, _projectId: string, sessionId: string) =>
    sessions.failSession(projectDataSql(), sessionId) !== null,
  cleanupWorkspaceActivity: async () => {},
  // The attention-answer route.
  prepareAttentionAnswer: async (
    _env: unknown,
    _projectId: string,
    sessionId: string,
    markerId: string,
    answer: string
  ) => attention.prepareAttentionAnswer(projectDataSql(), sessionId, markerId, answer),
  releaseAttentionAnswer: async (
    _env: unknown,
    _projectId: string,
    sessionId: string,
    markerId: string,
    answer: string
  ) => attention.releaseAttentionAnswer(projectDataSql(), sessionId, markerId, answer),
  completeAttentionAnswer: async (
    _env: unknown,
    _projectId: string,
    sessionId: string,
    markerId: string,
    answer: string
  ) => attention.completeAttentionAnswer(projectDataSql(), sessionId, markerId, answer),
}));

vi.mock('../../src/middleware/auth', () => ({
  requireAuth: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requireApproved: () => async (_c: unknown, next: () => Promise<void>) => next(),
  getUserId: () => 'user-1',
}));

/** The credential generation each callback token was minted for, in mint order. */
const mintedGenerations = vi.hoisted(() => ({
  node: [] as Array<string | null>,
  workspace: [] as Array<string | null>,
}));

vi.mock('../../src/services/jwt', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/jwt')>()),
  signNodeManagementToken: async () => ({ token: 'node-management-token' }),
  signNodeCallbackToken: async (
    _nodeId: string,
    _env: unknown,
    options: { callbackGeneration: string | null }
  ) => {
    mintedGenerations.node.push(options.callbackGeneration);
    return 'node-callback-token';
  },
  signCurrentNodeCallbackToken: async () => 'node-callback-token',
  signCallbackToken: async (
    _workspaceId: string,
    _env: unknown,
    options: { callbackGeneration: string | null }
  ) => {
    mintedGenerations.workspace.push(options.callbackGeneration);
    return 'workspace-callback-token';
  },
  signCurrentWorkspaceCallbackToken: async () => 'workspace-callback-token',
  // The stand-in tokens carry the generation they were last minted for, checked for real.
  verifyCallbackToken: async (token: string, env: Env) => {
    const scope = token === 'node-callback-token' ? 'node' : 'workspace';
    const callbackGeneration = mintedGenerations[scope].at(-1) ?? null;
    const workspace = scope === 'node' ? NODE_ID : WORKSPACE_ID;
    await assertCallbackCredentialGenerationCurrent(env, scope, workspace, callbackGeneration);
    return { workspace, type: 'callback', scope, callbackGeneration };
  },
}));

const PROJECT_ID = 'project-1';
const USER_ID = 'user-1';
const NODE_ID = 'node-1';
const WORKSPACE_ID = 'workspace-1';
const CHAT_SESSION_ID = 'chat-1';
const AGENT_SESSION_ID = 'agent-1';
const TASK_ID = 'task-1';
const HOME_BYTES = 4;
const HOME_SHA256 = 'ab'.repeat(32);
const AGENT_PATH = `/workspaces/${WORKSPACE_ID}/agent-sessions/${AGENT_SESSION_ID}`;
const CAPABILITIES_PATH = buildVmPromptDeliveryCapabilitiesPath(WORKSPACE_ID);

/** The two calls a starting container makes to SAM before its session is restored. */
type ReadyCall = 'node' | 'workspace';

/**
 * The vm-agent process inside the Instant container. It answers only while the
 * container runs, so a prompt can be accepted only after a real wake.
 */
class ContainerVmAgent {
  running = true;
  starts = 0;
  readonly prompts: string[] = [];
  /** Cancel/stop signals the agent received, by path. */
  readonly signals: string[] = [];
  readonly requests: { method: string; path: string }[] = [];
  readonly creations: {
    sessionId: string;
    label: string;
    chatSessionId: string;
    projectId: string;
    mcpServers: { name: string; url: string; token: string }[];
  }[] = [];
  /** The bodies of `/start`: an agent that begins again instead of resuming. */
  readonly freshStarts: { initialPrompt: string; deliveryId: string; queuedPrompt?: boolean }[] =
    [];
  /**
   * A current agent (`queuedPromptStart`): a start that carries a queued delivery takes it, and a
   * later submit of that delivery is a duplicate, not a turn (queued_prompt_start_test.go). The
   * default is an agent that predates it.
   */
  queuedPromptStart = false;
  private readonly startedDeliveries = new Set<string>();
  /** What the agent answers to a restore. */
  restoreAnswer: Record<string, unknown> = { status: 'restored', degradation: 'none', skipped: [] };
  createStatus = 201;
  workspaceStatus = 201;
  readonly hydratedWorkspaces: {
    workspaceId: string;
    branch: string;
    defaultBranch: string;
    baseBranch: string;
    callbackToken: string;
  }[] = [];
  /** Requests that get no answer until the test says so, by the end of their path. */
  readonly slow = new Map<string, Promise<void>>();
  onRequest: (() => void) | null = null;
  /** Holds back only the answer to a prompt that was already accepted. */
  lateAnswer: Promise<void> | null = null;
  private readonly receipts = new Map<string, VmPromptDeliveryReceipt>();
  /** The process is there but answers nothing any more. */
  hung = false;
  /** Starts that found the process there, and waited for it to answer. */
  waits = 0;
  /** Ready calls that get no answer: the container's own network failed. */
  readonly lostReadyCalls = new Set<ReadyCall>();
  /** Holds a restore open so a test can observe the wake mid-flight. */
  restoreGate: Promise<void> | null = null;
  onRestore: (() => void) | null = null;
  private notifyRestoreStarted: (() => void) | null = null;
  readonly restoreStarted = new Promise<void>((resolve) => {
    this.notifyRestoreStarted = resolve;
  });

  constructor(
    private readonly captureSnapshot: () => Promise<void>,
    private readonly reportReady: (call: ReadyCall) => Promise<void>
  ) {}

  get runtimeIdentity(): string {
    return `runtime-${this.starts}`;
  }

  /** As `runStandaloneMode` does: the process reports its node ready as soon as it is up. */
  async start(): Promise<void> {
    this.running = true;
    this.hung = false;
    this.starts += 1;
    await this.ready('node');
  }

  private async ready(call: ReadyCall): Promise<void> {
    if (!this.lostReadyCalls.has(call)) await this.reportReady(call);
  }

  stop(): void {
    this.running = false;
  }

  async fetch(request: Request, signal?: AbortSignal | null): Promise<Response> {
    if (!this.running) throw new TypeError('Network connection lost.');
    const { pathname } = new URL(request.url);
    this.requests.push({ method: request.method, path: pathname });
    this.onRequest?.();
    if (this.hung) await neverAnswer(signal ?? request.signal);
    if (pathname === '/health') return Response.json({ status: 'healthy' });
    await this.slow.get(pathname.slice(pathname.lastIndexOf('/')));
    if (pathname === '/workspaces' && request.method === 'POST') {
      if (
        request.headers.get('Authorization') !== 'Bearer node-management-token' ||
        request.headers.get('X-SAM-Workspace-Id') !== WORKSPACE_ID ||
        request.headers.get('X-SAM-Node-Id') !== NODE_ID
      )
        return Response.json({ error: 'UNAUTHORIZED' }, { status: 401 });
      const metadata = (await request.json()) as ContainerVmAgent['hydratedWorkspaces'][number];
      this.hydratedWorkspaces.push(metadata);
      // The standalone agent reports the workspace ready before it answers the create request.
      if (this.workspaceStatus === 201) await this.ready('workspace');
      return this.workspaceStatus === 201
        ? Response.json({ id: metadata.workspaceId, status: 'running' }, { status: 201 })
        : Response.json({ error: 'HYDRATION_REFUSED' }, { status: this.workspaceStatus });
    }
    if (pathname === `/workspaces/${WORKSPACE_ID}/agent-sessions` && request.method === 'POST') {
      if (
        request.headers.get('Authorization') !== 'Bearer node-management-token' ||
        request.headers.get('X-SAM-Workspace-Id') !== WORKSPACE_ID ||
        request.headers.get('X-SAM-Node-Id') !== NODE_ID
      )
        return Response.json({ error: 'UNAUTHORIZED' }, { status: 401 });
      const body = (await request.json()) as ContainerVmAgent['creations'][number];
      this.creations.push(body);
      return this.createStatus === 201
        ? Response.json({ sessionId: body.sessionId }, { status: 201 })
        : Response.json({ error: 'CREATE_REFUSED' }, { status: this.createStatus });
    }
    if (pathname === CAPABILITIES_PATH) {
      return Response.json({
        ...versionedPromptCapabilities(this.runtimeIdentity),
        sessionRuntimeContract: { supported: true, version: 1 },
        ...(this.queuedPromptStart ? { queuedPromptStart: true } : {}),
      });
    }
    if (pathname === `${AGENT_PATH}/restore`) {
      this.notifyRestoreStarted?.();
      this.onRestore?.();
      await this.restoreGate;
      return Response.json(this.restoreAnswer);
    }
    if (pathname === `${AGENT_PATH}/start`) {
      const start = (await request.json()) as ContainerVmAgent['freshStarts'][number];
      this.freshStarts.push(start);
      if (this.queuedPromptStart && start.queuedPrompt === true && start.deliveryId) {
        const taken = acceptedPromptResponse(
          AGENT_SESSION_ID,
          start.deliveryId,
          this.runtimeIdentity,
          Date.now()
        );
        // This agent admits the message at once, so its stored receipt is in flight; the start's own
        // 202 is sent before admission, as the real agent's is: unclaimed and with no runtime yet.
        // The not-yet-admitted order is covered in eviction-restored-session-prompt.test.ts.
        this.startedDeliveries.add(start.deliveryId);
        this.receipts.set(start.deliveryId, taken.receipt);
        return Response.json(
          { ...taken, receipt: { ...taken.receipt, state: 'accepted', runtimeIdentity: '' } },
          { status: 202 }
        );
      }
      return Response.json({ status: 'started' });
    }
    if (pathname === `${AGENT_PATH}/hibernate`) {
      await this.captureSnapshot();
      return Response.json({ status: 'pending', accepted: true });
    }
    if (pathname === `${AGENT_PATH}/cancel`) {
      this.signals.push(pathname);
      return Response.json({ error: 'no prompt in flight' }, { status: 409 });
    }
    if (pathname === `${AGENT_PATH}/stop`) {
      this.signals.push(pathname);
      return Response.json({ status: 'stopped' });
    }
    if (pathname === `${AGENT_PATH}/suspend`) {
      this.signals.push(pathname);
      return Response.json({ status: 'suspended' });
    }
    if (pathname === `${AGENT_PATH}/prompt`) {
      const body = (await request.json()) as { prompt: string; deliveryId: string };
      const carried = this.startedDeliveries.has(body.deliveryId)
        ? this.receipts.get(body.deliveryId)
        : undefined;
      if (carried) {
        return Response.json({
          status: 'duplicate',
          sessionId: AGENT_SESSION_ID,
          receipt: carried,
        });
      }
      const accepted = acceptedPromptResponse(
        AGENT_SESSION_ID,
        body.deliveryId,
        this.runtimeIdentity,
        Date.now()
      );
      this.prompts.push(body.prompt);
      this.receipts.set(body.deliveryId, accepted.receipt);
      await this.lateAnswer;
      return Response.json(accepted);
    }
    if (pathname.startsWith(`${AGENT_PATH}/prompt-receipts/`)) {
      const deliveryId = pathname.slice(pathname.lastIndexOf('/') + 1);
      const receipt = this.receipts.get(deliveryId);
      return receipt
        ? Response.json(receipt)
        : Response.json(missingPromptReceipt(deliveryId, this.runtimeIdentity), { status: 404 });
    }
    return Response.json({ error: `unexpected ${request.method} ${pathname}` }, { status: 404 });
  }
}

/** As a real fetch to a process that hangs: only the caller's own limit ends it. */
function neverAnswer(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  });
}

describe('Instant session wake after idle sleep', () => {
  let d1: Database.Database;
  let projectDataDb: Database.Database;
  let env: Env;
  let container: VmAgentContainer;
  let containerStorage: Map<string, unknown>;
  let vmAgent: ContainerVmAgent;
  let deliveries = 0;
  let background: Promise<unknown>[] = [];
  let kvValues: Map<string, { value: string; expiresAt: number | null }>;
  /** What the next checkpoints leave out, and how a degraded one looks. */
  let checkpoint: Partial<SessionSnapshotManifest> = {};

  /** What the vm-agent does to capture a snapshot: prepare, upload HOME, complete. */
  async function captureSnapshot(): Promise<void> {
    const db = drizzle(env.DATABASE, { schema });
    const prepared = await prepareSessionSnapshot(db, env, {
      workspaceId: WORKSPACE_ID,
      nodeId: NODE_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      chatSessionId: CHAT_SESSION_ID,
      agentSessionId: AGENT_SESSION_ID,
      runtime: 'cf-container',
    });
    await env.R2.put(prepared.keys.home, 'home');
    const manifest: SessionSnapshotManifest = {
      version: 1,
      chatSessionId: CHAT_SESSION_ID,
      workspaceId: WORKSPACE_ID,
      status: 'available',
      degradation: 'none',
      skipped: [],
      artifacts: { home: { sizeBytes: HOME_BYTES, sha256: HOME_SHA256 } },
      createdAt: new Date().toISOString(),
      ...checkpoint,
    };
    await completeSessionSnapshot(db, env, {
      workspaceId: WORKSPACE_ID,
      chatSessionId: CHAT_SESSION_ID,
      agentSessionId: AGENT_SESSION_ID,
      runtime: 'cf-container',
      baseCommit: null,
      status: 'available',
      degradation: 'none',
      captureGeneration: prepared.generation,
      artifactSha256: { homeSha256: HOME_SHA256 },
      manifest,
      artifactSizes: { homeBytes: HOME_BYTES },
    });
  }

  function r2Bucket(): R2Bucket {
    const objects = new Map<string, number>();
    return {
      put: async (key: string, value: string) => {
        objects.set(key, value.length);
      },
      head: async (key: string) => {
        const size = objects.get(key);
        return size === undefined ? null : { size, checksums: {} };
      },
      delete: async (keys: string | string[]) => {
        for (const key of [keys].flat()) objects.delete(key);
      },
    } as unknown as R2Bucket;
  }

  /** What the container object did to its alarm. */
  let alarms: string[] = [];
  /** How often the container object had itself unloaded. */
  let unloads = 0;
  function newContainer(branch = 'main'): VmAgentContainer {
    alarms = [];
    unloads = 0;
    containerStorage = new Map<string, unknown>([
      ['lifecycleStatus', 'running'],
      [
        'launchConfig',
        {
          nodeId: NODE_ID,
          workspaceId: WORKSPACE_ID,
          projectId: PROJECT_ID,
          chatSessionId: CHAT_SESSION_ID,
          repository: 'owner/repo',
          branch,
          workspaceDir: '/workspaces/repo',
          controlPlaneUrl: 'https://api.example.test',
          vmAgentPort: 8080,
        },
      ],
    ]);
    return containerObject();
  }

  /** The Durable Object over what it stored: also what is left after Cloudflare restarts it. */
  function containerObject(): VmAgentContainer {
    const values = containerStorage;
    const storage = {
      get: async (key: string) => values.get(key),
      put: async (key: string, value: unknown) => {
        values.set(key, value);
      },
      delete: async (key: string) => values.delete(key),
      setAlarm: async () => {
        alarms.push('set');
      },
      deleteAlarm: async () => {
        alarms.push('deleted');
      },
      getAlarm: async () => (alarms.at(-1) === 'set' ? Date.now() : null),
      sync: async () => {},
    };
    const instance = new VmAgentContainer(
      {
        storage,
        container: {
          get running() {
            return vmAgent.running;
          },
          // The direct port: unlike `containerFetch`, it can never start a container.
          getTcpPort: () => ({
            fetch: (input: string | Request, init?: RequestInit) =>
              // The caller's own signal: Node may collect the one a Request derives from it.
              vmAgent.fetch(new Request(input, init), init?.signal),
          }),
        },
        waitUntil: (promise: Promise<unknown>) => background.push(promise),
        abort: () => {
          unloads += 1;
        },
      } as unknown as DurableObjectState<Record<string, never>>,
      env
    );
    // The container runtime the Durable Object drives.
    Object.assign(instance, {
      stop: async () => vmAgent.stop(),
      destroy: async () => vmAgent.stop(),
      getState: async () => ({ status: vmAgent.running ? 'running' : 'stopped' }),
      containerFetch: (request: Request) => vmAgent.fetch(request),
    });
    return instance;
  }

  function seedLiveInstantSession(): void {
    const now = new Date().toISOString();
    d1.prepare(
      `INSERT INTO users (id, name, email) VALUES (?, 'Developer', 'developer@example.com')`
    ).run(USER_ID);
    d1.prepare(
      `INSERT INTO projects (id, user_id, name, repository, default_branch) VALUES (?, ?, 'SAM', 'owner/repo', 'main')`
    ).run(PROJECT_ID, USER_ID);
    d1.prepare(
      `INSERT INTO project_members (project_id, user_id, role, status) VALUES (?, ?, 'owner', 'active')`
    ).run(PROJECT_ID, USER_ID);
    d1.prepare(
      `INSERT INTO nodes (id, user_id, name, status, health_status, runtime, node_role,
                          runtime_incarnation_id, created_at, updated_at)
       VALUES (?, ?, 'instant', 'running', 'healthy', 'cf-container', 'workspace',
               'incarnation-1', ?, ?)`
    ).run(NODE_ID, USER_ID, now, now);
    d1.prepare(
      `INSERT INTO workspaces (id, user_id, node_id, project_id, chat_session_id, name,
                               repository, branch, status, eviction_generation, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'instant', 'owner/repo', 'main', 'running', NULL, ?, ?)`
    ).run(WORKSPACE_ID, USER_ID, NODE_ID, PROJECT_ID, CHAT_SESSION_ID, now, now);
    d1.prepare(
      `INSERT INTO agent_sessions (id, workspace_id, user_id, status, agent_type, created_at, updated_at)
       VALUES (?, ?, ?, 'running', 'claude-code', ?, ?)`
    ).run(AGENT_SESSION_ID, WORKSPACE_ID, USER_ID, now, now);
    d1.prepare(
      `INSERT INTO tasks (id, project_id, user_id, workspace_id, chat_session_id, status,
                          task_mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'in_progress', 'conversation', ?, ?)`
    ).run(TASK_ID, PROJECT_ID, USER_ID, WORKSPACE_ID, CHAT_SESSION_ID, now, now);
    d1.prepare(
      `INSERT INTO session_summaries (id, project_id, user_id, status, task_id, workspace_id,
                                      message_count, started_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, 2, ?, ?)`
    ).run(CHAT_SESSION_ID, PROJECT_ID, USER_ID, TASK_ID, WORKSPACE_ID, Date.now(), Date.now());
    projectDataSql().exec(
      `INSERT INTO chat_sessions
         (id, workspace_id, task_id, created_by_user_id, topic, status, message_count,
          started_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Instant', 'active', 2, ?, ?, ?)`,
      CHAT_SESSION_ID,
      WORKSPACE_ID,
      TASK_ID,
      USER_ID,
      Date.now(),
      Date.now(),
      Date.now()
    );
  }

  /** The user's follow-up, as the prompt route accepts it into ProjectData's inbox. */
  function acceptFollowUp(content: string): string {
    deliveries += 1;
    const deliveryId = `delivery-${deliveries}`;
    acceptPromptDelivery(
      projectDataSql(),
      {},
      {
        deliveryId,
        targetSessionId: CHAT_SESSION_ID,
        displayContent: content,
        senderType: 'human',
        senderId: USER_ID,
        messageClass: 'deliver',
        sourceKind: 'user_followup',
        ttlMs: 60 * 60 * 1000,
      }
    );
    return deliveryId;
  }

  async function sendFollowUp(content: string): Promise<string> {
    const deliveryId = acceptFollowUp(content);
    await runDeliveryAlarm();
    return deliveryId;
  }

  async function runDeliveryAlarm(): Promise<void> {
    const claims: Promise<unknown>[] = [];
    processPromptDeliveryAlarm(projectDataSql(), env, {
      getProjectId: () => PROJECT_ID,
      transactionSync: <T>(callback: () => T) => callback(),
      waitUntil: (promise: Promise<unknown>) => void claims.push(promise),
      recalculateAlarm: async () => {},
      scheduleSummarySync: () => {},
      broadcastEvent: () => {},
      armIdleCleanup: () => {},
      nudgeDeliveries: (sessionId: string) =>
        nudgePromptDeliveriesForTarget(projectDataSql(), sessionId),
    });
    await Promise.all(claims);
    await Promise.all(background.splice(0));
  }

  function runtimeRows() {
    return {
      node: d1.prepare(`SELECT status, health_status FROM nodes WHERE id = ?`).get(NODE_ID),
      workspace: d1.prepare(`SELECT status FROM workspaces WHERE id = ?`).get(WORKSPACE_ID),
      agentSession: d1
        .prepare(`SELECT status FROM agent_sessions WHERE id = ?`)
        .get(AGENT_SESSION_ID),
      snapshot: d1
        .prepare(
          `SELECT sleep_status, sleeping_at IS NOT NULL AS asleep
             FROM session_snapshots WHERE chat_session_id = ?`
        )
        .get(CHAT_SESSION_ID),
    };
  }

  const SLEPT_ROWS = {
    node: { status: 'sleeping', health_status: 'unhealthy' },
    workspace: { status: 'sleeping' },
    agentSession: { status: 'sleeping' },
    snapshot: { sleep_status: 'sleeping', asleep: 1 },
  };

  /** A committed in-place wake: the runtime rows are running and the snapshot is awake. */
  const AWAKE_ROWS = {
    node: { status: 'running', health_status: 'healthy' },
    workspace: { status: 'running' },
    agentSession: { status: 'running' },
    snapshot: { sleep_status: null, asleep: 0 },
  };

  /** What the stop route's teardown leaves; the snapshot row goes with the session. */
  const ARCHIVED_ROWS = {
    node: { status: 'deleted', health_status: 'stale' },
    workspace: undefined,
    agentSession: { status: 'stopped' },
    snapshot: undefined,
  };

  function wakeFailures() {
    return {
      // A failed wake is one open inbox error item in D1 (slice E), never a marker.
      markers: [
        ...projectDataSql()
          .exec(
            `SELECT kind, reason FROM session_attention_markers
              WHERE session_id = ? AND resolved_at IS NULL`,
            CHAT_SESSION_ID
          )
          .toArray(),
        ...d1
          .prepare(
            `SELECT kind, assignee_user_id AS assignee, answer_spec_json AS spec FROM asks
              WHERE dedupe_key = ? AND status = 'open'`
          )
          .all(`error:wake:${CHAT_SESSION_ID}`),
      ],
      messages: projectDataSql()
        .exec(
          `SELECT content FROM chat_messages
            WHERE session_id = ? AND role = 'system' AND content LIKE 'Wake failed:%'`,
          CHAT_SESSION_ID
        )
        .toArray(),
    };
  }

  function routesApp(): Hono<{ Bindings: Env }> {
    const app = new Hono<{ Bindings: Env }>();
    app.onError((err, c) =>
      err instanceof AppError
        ? c.json(err.toJSON(), err.statusCode as never)
        : c.json({ error: 'INTERNAL_ERROR', message: err.message }, 500)
    );
    app.route('/api/projects/:projectId/sessions', chatRoutes);
    app.route('/api/projects/:projectId/tasks', crudRoutes);
    app.route('/api/workspaces', agentSessionRoutes);
    app.route('/api/workspaces', agentSessionSuspendResumeRoutes);
    app.route('/api/workspaces', lifecycleRoutes);
    app.route('/api/workspaces', workspaceCrudRoutes);
    app.route('/api/nodes', nodeLifecycleRoutes);
    return app;
  }

  /** A ready call as the container sends it, through the real callback routes. */
  async function reportReady(call: ReadyCall): Promise<void> {
    const path =
      call === 'node' ? `/api/nodes/${NODE_ID}/ready` : `/api/workspaces/${WORKSPACE_ID}/ready`;
    const response = await routesApp().request(
      path,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${call}-callback-token`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ status: 'running' }),
      },
      env,
      {
        waitUntil: (promise: Promise<unknown>) => background.push(promise),
        passThroughOnException: () => {},
        props: {},
      } as unknown as ExecutionContext
    );
    expect(response.status, await response.text()).toBe(200);
  }

  /** A chat action as the browser sends it, through the real chat routes. */
  async function postChatAction(action: 'stop' | 'cancel' | 'sleep'): Promise<Response> {
    return routesApp().request(
      `/api/projects/${PROJECT_ID}/sessions/${CHAT_SESSION_ID}/${action}`,
      { method: 'POST' },
      env
    );
  }

  /** The workspace page's stop or suspend button for one agent session. */
  async function postWorkspaceAgentAction(
    action: 'stop' | 'suspend',
    agentSessionId = AGENT_SESSION_ID
  ): Promise<Response> {
    return routesApp().request(
      `/api/workspaces/${WORKSPACE_ID}/agent-sessions/${agentSessionId}/${action}`,
      { method: 'POST' },
      env
    );
  }

  /**
   * A second agent session, older than the chat's. The session sleep marks only the newest
   * one `sleeping` (`completeSleepTeardown`), so this row stays `running` on a slept node.
   */
  function seedOlderRunningAgentSession(): string {
    const id = 'agent-0';
    const earlier = new Date(Date.now() - 60_000).toISOString();
    d1.prepare(
      `INSERT INTO agent_sessions (id, workspace_id, user_id, status, agent_type, created_at, updated_at)
       VALUES (?, ?, ?, 'running', 'claude-code', ?, ?)`
    ).run(id, WORKSPACE_ID, USER_ID, earlier, earlier);
    return id;
  }

  function agentSessionStatus(id: string): unknown {
    return d1.prepare(`SELECT status FROM agent_sessions WHERE id = ?`).pluck().get(id);
  }

  /** The agent asked a question before it slept; the user picks an answer in the chat. */
  async function answerAttentionRequest(): Promise<Response> {
    const marker = attention.createAttentionMarker(projectDataSql(), {
      sessionId: CHAT_SESSION_ID,
      taskId: TASK_ID,
      workspaceId: WORKSPACE_ID,
      kind: 'needs_input',
      source: 'agent',
      metadata: JSON.stringify({ options: ['Ship it', 'Hold'] }),
    });
    return routesApp().request(
      `/api/projects/${PROJECT_ID}/sessions/${CHAT_SESSION_ID}/attention/${marker.id}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer: 'Ship it' }),
      },
      env
    );
  }

  /** The workspace page's resume button for one agent session. */
  async function postWorkspaceAgentResume(): Promise<Response> {
    return routesApp().request(
      `/api/workspaces/${WORKSPACE_ID}/agent-sessions/${AGENT_SESSION_ID}/resume`,
      { method: 'POST' },
      env
    );
  }

  /** The snapshot generation the next wake would restore. */
  function restorableGeneration(): unknown {
    return d1
      .prepare(`SELECT snapshot_generation FROM session_snapshots WHERE chat_session_id = ?`)
      .pluck()
      .get(CHAT_SESSION_ID);
  }

  /** The container's own idle timeout (`sleepAfter`) — the trigger in the incident. */
  async function sleepOnContainerIdleTimeout(): Promise<void> {
    await container.onActivityExpired();
  }

  /** The scheduled sweep and the Sleep button both run `sleepWorkspaceSession`. */
  async function sleepThroughSessionSleep(): Promise<void> {
    await sleepWorkspaceSession(env, {
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      reason: 'idle',
    });
  }

  beforeEach(async () => {
    d1 = new Database(':memory:');
    createAllSchemaTables(d1, schema);
    // The shipped inbox migrations: a failed wake files an `asks` row on its dedupe index.
    d1.exec('DROP TABLE asks');
    for (const file of ['0245_asks.sql', '0247_asks_questions.sql', '0248_asks_system_errors.sql'])
      applySqliteMigration(d1, new URL(`../../src/db/migrations/${file}`, import.meta.url));
    d1.exec(
      'CREATE UNIQUE INDEX idx_session_snapshots_chat_session_id ON session_snapshots(chat_session_id)'
    );
    projectDataDb = new Database(':memory:');
    projectData.sql = createSqlStorage(projectDataDb);
    projectData.idleSince = Date.now() - 60_000;
    runMigrations(projectData.sql);
    kvValues = new Map();
    const kv = {
      put: async (key: string, value: string, options?: { expirationTtl?: number }) => {
        kvValues.set(key, {
          value,
          expiresAt: options?.expirationTtl ? Date.now() + options.expirationTtl * 1000 : null,
        });
      },
      get: async (key: string, options?: { type?: string } | string) => {
        const row = kvValues.get(key);
        if (!row || (row.expiresAt !== null && row.expiresAt <= Date.now())) return null;
        return (typeof options === 'string' ? options : options?.type) === 'json'
          ? JSON.parse(row.value)
          : row.value;
      },
      delete: async (key: string) => {
        kvValues.delete(key);
      },
      list: async ({ prefix }: { prefix: string }) => ({
        keys: [...kvValues.keys()]
          .filter((key) => key.startsWith(prefix))
          .map((name) => ({ name })),
        list_complete: true,
      }),
    };
    env = {
      KV: kv,
      ENCRYPTION_KEY: Buffer.alloc(32, 5).toString('base64'),
      DATABASE: createSqliteD1(d1),
      R2: r2Bucket(),
      BASE_DOMAIN: 'example.test',
      CF_CONTAINER_ENABLED: 'true',
      SESSION_SNAPSHOT_POLL_INTERVAL_MS: '1',
      TASK_RUN_CLEANUP_DELAY_MS: '0',
    } as unknown as Env;
    background = [];
    Object.assign(env, {
      // NodeLifecycle is an external scheduling boundary in this vertical slice.
      // The real workspace deletion identity/proof SQL and container teardown execute.
      NODE_LIFECYCLE: {
        idFromName: (name: string) => name,
        get: () => ({
          claimWorkspaceDeletionAttempt: async (
            _node: string,
            _workspace: string,
            _user: string,
            expected: { nodeRuntimeIncarnationId: string; workspaceGeneration: string | null }
          ) => {
            // An Instant workspace is never evicted: production rows carry a NULL generation
            // (staging 2026-11-08: every cf-container workspace since October). A string here
            // hid that every slept Instant deletion threw.
            expect(expected).toMatchObject({
              // Of the runtime as it is now: a recovery gives it a new one.
              nodeRuntimeIncarnationId: d1
                .prepare('SELECT runtime_incarnation_id FROM nodes WHERE id = ?')
                .pluck()
                .get(NODE_ID),
              workspaceGeneration: null,
            });
            return 'claimed';
          },
          confirmWorkspaceDeletion: async () => {},
          scheduleWorkspaceDeletion: async () => {},
          // As the Durable Object does for the Sleep button.
          sleepWorkspaceSession: (input: SessionSleepRequest) =>
            runSessionSleepRequest(
              env,
              { waitUntil: (promise: Promise<unknown>) => void background.push(promise) },
              input
            ),
        }),
      },
      PROJECT_DATA: {
        idFromName: (name: string) => name,
        get: () => ({
          async signalSessionWakeReady(input: SessionWakeReadyInput) {
            if (!(await isSessionWakeReadyCurrent(env, input))) return 0;
            return applySessionWakeReady(projectDataSql(), input, Date.now());
          },
        }),
      },
    });
    vmAgent = new ContainerVmAgent(captureSnapshot, reportReady);
    // Substitute only the SDK compute boundary; keep the real guarded startup admission.
    vi.spyOn(Container.prototype, 'startAndWaitForPorts').mockImplementation(
      async (input: unknown) => {
        const { abort } =
          (input as { cancellationOptions?: { abort?: AbortSignal } }).cancellationOptions ?? {};
        // As the SDK: a running container is not started again, only asked until it answers.
        if (vmAgent.running && vmAgent.hung) {
          vmAgent.waits += 1;
          await neverAnswer(abort ?? new AbortController().signal);
        }
        await vmAgent.start();
      }
    );
    container = newContainer();
    Object.assign(env, {
      VM_AGENT_CONTAINER: { idFromName: (name: string) => name, get: () => container },
    });
    deliveries = 0;
    checkpoint = {};
    seedLiveInstantSession();
    // The turn-end checkpoint the agent captured after answering its first prompt.
    await captureSnapshot();
  });

  afterEach(async () => {
    await Promise.all(background.splice(0));
    projectData.sql = null;
    d1.close();
    projectDataDb.close();
    vi.restoreAllMocks();
  });

  // The third sleep writer, `persistRuntimeSleepingAfterRevokedWake`, leaves the same rows;
  // its round trip into the resumer runs on real D1 in
  // `tests/workers/instant-runtime-recovery-persistence.test.ts`, and its credential
  // retirement in `tests/unit/services/instant-sleep-credential-retirement-real-sql.test.ts`.
  describe.each([
    ['the container idle timeout', sleepOnContainerIdleTimeout],
    ['the session sleep', sleepThroughSessionSleep],
  ])('after %s', (_trigger, sleep) => {
    it('wakes the container in place and delivers the follow-up', async () => {
      await sleep();
      expect(vmAgent.running).toBe(false);
      expect(runtimeRows()).toEqual(SLEPT_ROWS);
      expect(d1.prepare('SELECT status FROM tasks WHERE id = ?').get(TASK_ID)).toEqual({
        status: 'in_progress',
      });

      const deliveryId = await sendFollowUp('Pick up where you left off.');

      expect(wakeFailures()).toEqual({ markers: [], messages: [] });
      expect(mailbox.getMessage(projectDataSql(), deliveryId)).toMatchObject({
        deliveryState: 'acked',
      });
      expect(vmAgent.starts).toBe(1);
      expect(vmAgent.prompts).toEqual(['Pick up where you left off.']);
      expect(vmAgent.creations).toHaveLength(1);
      const recreated = vmAgent.creations[0]!;
      expect(recreated).toMatchObject({
        sessionId: AGENT_SESSION_ID,
        label: 'Restored session',
        chatSessionId: CHAT_SESSION_ID,
        projectId: PROJECT_ID,
      });
      expect(recreated.mcpServers).toHaveLength(1);
      const server = recreated.mcpServers[0]!;
      expect(server).toMatchObject({ name: 'sam-mcp', url: 'https://api.example.test/mcp' });
      expect(await validateMcpToken(env.KV, server.token, env)).toMatchObject({
        userId: USER_ID,
        projectId: PROJECT_ID,
        workspaceId: WORKSPACE_ID,
        chatSessionId: CHAT_SESSION_ID,
        agentSessionId: AGENT_SESSION_ID,
        taskId: TASK_ID,
        taskMode: 'conversation',
      });
      const createIndex = vmAgent.requests.findIndex(
        (request) =>
          request.method === 'POST' && request.path === `/workspaces/${WORKSPACE_ID}/agent-sessions`
      );
      const restoreIndex = vmAgent.requests.findIndex(
        (request) => request.path === `${AGENT_PATH}/restore`
      );
      expect(createIndex).toBeGreaterThanOrEqual(0);
      expect(restoreIndex).toBeGreaterThan(createIndex);

      expect(d1.prepare('SELECT status FROM tasks WHERE id = ?').get(TASK_ID)).toEqual({
        status: 'in_progress',
      });
      expect(runtimeRows()).toEqual(AWAKE_ROWS);
      expect(getSession(projectDataSql(), CHAT_SESSION_ID)).toMatchObject({
        status: 'active',
      });
    });

    // While asleep, no credential an earlier runtime holds may be accepted for this node or
    // workspace: the sleep commit retires both generations, and the wake mints its own. The
    // real-JWT cases per route and per runtime are in
    // `tests/unit/services/instant-sleep-credential-retirement-real-sql.test.ts`.
    it('retires the runtime credentials while asleep and wakes with working ones, twice', async () => {
      const current = () =>
        d1
          .prepare(
            `SELECT n.callback_generation AS node, w.callback_generation AS workspace
               FROM workspaces w JOIN nodes n ON n.id = w.node_id WHERE w.id = ?`
          )
          .get(WORKSPACE_ID) as { node: string | null; workspace: string | null };
      const accepted = async (scope: 'node' | 'workspace', generation: string | null) =>
        assertCallbackCredentialGenerationCurrent(
          env,
          scope,
          scope === 'node' ? NODE_ID : WORKSPACE_ID,
          generation
        ).then(
          () => true,
          (err: unknown) => {
            if (err instanceof AppError && err.statusCode === 401) return false;
            throw err;
          }
        );
      const retired = new Set<string | null>();

      for (const prompt of ['First follow-up.', 'Second follow-up.']) {
        const beforeSleep = current();
        expect(await accepted('node', beforeSleep.node)).toBe(true);
        expect(await accepted('workspace', beforeSleep.workspace)).toBe(true);

        await sleep();
        expect(runtimeRows()).toEqual(SLEPT_ROWS);
        const asleep = current();
        expect(asleep.node).toEqual(expect.any(String));
        expect(asleep.node).not.toBe(beforeSleep.node);
        expect(asleep.workspace).not.toBe(beforeSleep.workspace);
        expect(await accepted('node', beforeSleep.node)).toBe(false);
        expect(await accepted('workspace', beforeSleep.workspace)).toBe(false);
        retired.add(beforeSleep.node);

        mintedGenerations.node.length = 0;
        mintedGenerations.workspace.length = 0;
        const deliveryId = await sendFollowUp(prompt);
        expect(mailbox.getMessage(projectDataSql(), deliveryId)).toMatchObject({
          deliveryState: 'acked',
        });
        expect(runtimeRows()).toEqual(AWAKE_ROWS);
        const woken = current();
        expect(retired.has(woken.node)).toBe(false);
        expect(woken.node).not.toBe(asleep.node);
        // The woken container is handed credentials for the generation it runs under.
        expect(mintedGenerations.node).toEqual([woken.node]);
        expect(mintedGenerations.workspace).toEqual([woken.workspace]);
        expect(await accepted('node', woken.node)).toBe(true);
        for (const old of retired) expect(await accepted('node', old)).toBe(false);
        // The woken turn ends with a checkpoint, which releases its keepalive.
        await captureSnapshot();
        await markVmAgentContainerActiveWorkEndedBestEffort(
          env,
          NODE_ID,
          'session_snapshot_complete'
        );
      }
      expect(vmAgent.prompts).toEqual(['First follow-up.', 'Second follow-up.']);
    });

    // Staging 2026-11-03..08: the stale-workspace safety net queued slept Instant workspaces
    // for deletion, each attempt moved the row to `stopping`, and the next follow-up was
    // refused with "The sleeping container runtime is gone". The sleeping VM control lives in
    // `tests/workers/instant-sleeping-deletion-guard.test.ts`.
    it('is not queued for deletion by the stale-workspace safety net, and still wakes', async () => {
      await sleep();
      // The fixture helper applies no column defaults; the sweep skips user-owned nodes.
      d1.prepare(`UPDATE nodes SET node_class = 'managed' WHERE id = ?`).run(NODE_ID);
      const lifecycle = env.NODE_LIFECYCLE.get(env.NODE_LIFECYCLE.idFromName(NODE_ID));
      const queued: string[] = [];
      Object.assign(env, {
        NODE_LIFECYCLE: {
          idFromName: (name: string) => name,
          get: () => ({
            ...lifecycle,
            scheduleWorkspaceDeletion: async (_node: string, workspaceId: string) => {
              queued.push(workspaceId);
              return true;
            },
          }),
        },
      });
      const result = emptyResult();

      await sweepStaleStoppedWorkspaces(
        drizzle(env.DATABASE, { schema }),
        env,
        new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        resolveCleanupConfig(env),
        result
      );

      expect(queued).toEqual([]);
      expect(result.errors).toBe(0);
      expect(runtimeRows()).toEqual(SLEPT_ROWS);

      const deliveryId = await sendFollowUp('Still there?');

      expect(wakeFailures()).toEqual({ markers: [], messages: [] });
      expect(mailbox.getMessage(projectDataSql(), deliveryId)).toMatchObject({
        deliveryState: 'acked',
      });
      expect(vmAgent.prompts).toEqual(['Still there?']);
      expect(runtimeRows()).toEqual(AWAKE_ROWS);
    });
  });

  it('hydrates the canonical project default branch rather than the task checkout branch', async () => {
    d1.prepare(
      "UPDATE projects SET default_branch = 'develop', repository = 'owner/repo' WHERE id = ?"
    ).run(PROJECT_ID);
    d1.prepare("UPDATE workspaces SET branch = 'sam/task-change' WHERE id = ?").run(WORKSPACE_ID);
    container = newContainer('sam/task-change');
    await sleepOnContainerIdleTimeout();
    expect((await postWorkspaceAgentResume()).status).toBe(200);
    expect(vmAgent.hydratedWorkspaces).toHaveLength(1);
    expect(vmAgent.hydratedWorkspaces[0]).toMatchObject({
      workspaceId: WORKSPACE_ID,
      repository: 'owner/repo',
      branch: 'sam/task-change',
      defaultBranch: 'develop',
      baseBranch: 'develop',
      projectId: PROJECT_ID,
      taskId: TASK_ID,
      callbackToken: 'workspace-callback-token',
    });
    const workspaceIndex = vmAgent.requests.findIndex(
      (request) => request.method === 'POST' && request.path === '/workspaces'
    );
    const sessionIndex = vmAgent.requests.findIndex(
      (request) =>
        request.method === 'POST' && request.path === `/workspaces/${WORKSPACE_ID}/agent-sessions`
    );
    const restoreIndex = vmAgent.requests.findIndex(
      (request) => request.path === `${AGENT_PATH}/restore`
    );
    expect(workspaceIndex).toBeGreaterThanOrEqual(0);
    expect(sessionIndex).toBeGreaterThan(workspaceIndex);
    expect(restoreIndex).toBeGreaterThan(sessionIndex);
    expect(runtimeRows()).toEqual(AWAKE_ROWS);
  });
  it('retires the slept container credentials and mints the woken runtime its own', async () => {
    const generationsBeforeWake = () =>
      d1
        .prepare(
          `SELECT w.callback_generation AS workspaceGeneration,
                  n.callback_generation AS nodeGeneration,
                  n.runtime_incarnation_id AS incarnation
             FROM workspaces w JOIN nodes n ON n.id = w.node_id WHERE w.id = ?`
        )
        .get(WORKSPACE_ID) as {
        workspaceGeneration: string | null;
        nodeGeneration: string | null;
        incarnation: string | null;
      };
    await sleepOnContainerIdleTimeout();
    const slept = generationsBeforeWake();
    // The slept runtime's agent session holds an MCP token for the slept generation.
    await storeMcpToken(env.KV, 'mcp-token-of-slept-runtime', {
      taskId: TASK_ID,
      contextType: 'task',
      taskMode: 'task',
      projectId: PROJECT_ID,
      userId: USER_ID,
      workspaceId: WORKSPACE_ID,
      chatSessionId: CHAT_SESSION_ID,
      agentSessionId: AGENT_SESSION_ID,
      callbackGeneration: slept.workspaceGeneration,
      createdAt: new Date().toISOString(),
    });
    mintedGenerations.node.length = 0;
    mintedGenerations.workspace.length = 0;

    expect((await postWorkspaceAgentResume()).status).toBe(200);
    expect(runtimeRows()).toEqual(AWAKE_ROWS);

    // The wake rotated both rows to the new runtime incarnation, in the write that woke it.
    const woken = generationsBeforeWake();
    expect(woken.incarnation).not.toBe(slept.incarnation);
    expect(woken.workspaceGeneration).toBe(woken.incarnation);
    expect(woken.nodeGeneration).toBe(woken.incarnation);
    expect(woken.workspaceGeneration).not.toBe(slept.workspaceGeneration);
    // Every callback token handed to the new container carries the new generation.
    expect(mintedGenerations.node).toEqual([woken.incarnation]);
    expect(mintedGenerations.workspace).toEqual([woken.incarnation]);
    // The restored agent session got a fresh MCP token for the new generation ...
    const samToken = vmAgent.creations.at(-1)?.mcpServers[0]?.token;
    expect(samToken).toEqual(expect.any(String));
    expect(await validateActiveWorkspaceMcpToken(env, samToken!)).toMatchObject({
      agentSessionId: AGENT_SESSION_ID,
      callbackGeneration: woken.incarnation,
    });
    // ... and the slept runtime's token is refused although the workspace runs. It is kept, not
    // deleted (a VM restart's agent still has to exchange such a token), so it simply idles out;
    // only the new runtime's workspace token could exchange it, for the same workspace.
    expect(await validateActiveWorkspaceMcpToken(env, 'mcp-token-of-slept-runtime')).toBeNull();
    expect(kvValues.has('mcp:mcp-token-of-slept-runtime')).toBe(true);
  });

  // The container idle timeout must leave a running container its credentials until its
  // sleep commits, and must retire them whenever it sleeps the runtime. Each case starts from
  // known generations so an unchanged pair is evidence, not two NULLs.
  describe('callback credentials at the container idle timeout', () => {
    const LIVE = { node: 'gen-live-node', workspace: 'gen-live-workspace' };
    const generations = () =>
      d1
        .prepare(
          `SELECT n.callback_generation AS node, w.callback_generation AS workspace
             FROM workspaces w JOIN nodes n ON n.id = w.node_id WHERE w.id = ?`
        )
        .get(WORKSPACE_ID) as { node: string | null; workspace: string | null };
    const sleepStatus = () =>
      d1
        .prepare(`SELECT sleep_status FROM session_snapshots WHERE chat_session_id = ?`)
        .pluck()
        .get(CHAT_SESSION_ID);
    const accepted = async (scope: 'node' | 'workspace', generation: string | null) =>
      assertCallbackCredentialGenerationCurrent(
        env,
        scope,
        scope === 'node' ? NODE_ID : WORKSPACE_ID,
        generation
      ).then(
        () => true,
        (err: unknown) => {
          if (err instanceof AppError && err.statusCode === 401) return false;
          throw err;
        }
      );

    beforeEach(() => {
      d1.prepare(`UPDATE nodes SET callback_generation = ? WHERE id = ?`).run(LIVE.node, NODE_ID);
      d1.prepare(`UPDATE workspaces SET callback_generation = ? WHERE id = ?`).run(
        LIVE.workspace,
        WORKSPACE_ID
      );
    });

    it('keeps the running container credentials while a checkpoint is still being captured', async () => {
      await prepareSessionSnapshot(drizzle(env.DATABASE, { schema }), env, {
        workspaceId: WORKSPACE_ID,
        nodeId: NODE_ID,
        projectId: PROJECT_ID,
        userId: USER_ID,
        chatSessionId: CHAT_SESSION_ID,
        agentSessionId: AGENT_SESSION_ID,
        runtime: 'cf-container',
      });
      await sleepOnContainerIdleTimeout();
      expect(vmAgent.running).toBe(true);
      expect(runtimeRows().workspace).toEqual({ status: 'running' });
      expect(generations()).toEqual(LIVE);
      expect(await accepted('node', LIVE.node)).toBe(true);
    });

    it('keeps the running container credentials when the checkpoint is not durable', async () => {
      const r2 = env.R2;
      Object.assign(env, { R2: { ...r2, head: async () => null } });
      await sleepOnContainerIdleTimeout();
      expect(vmAgent.running).toBe(true);
      expect(sleepStatus()).not.toBe('sleeping');
      expect(generations()).toEqual(LIVE);
      expect(await accepted('workspace', LIVE.workspace)).toBe(true);
    });

    // The grant and the retirement are one transaction: when the commit fails after the
    // point of no return, neither applies, and the roll-forward retires them together.
    it('retires nothing when the sleep commit fails, and retires both when it rolls forward', async () => {
      // The commit itself fails (the grant writes `sleeping_at`), after teardown has begun.
      d1.exec(`CREATE TRIGGER refuse_sleep_commit BEFORE UPDATE OF sleeping_at ON session_snapshots
               WHEN NEW.sleeping_at IS NOT NULL
               BEGIN SELECT RAISE(ABORT, 'injected D1 failure'); END`);
      await sleepOnContainerIdleTimeout();
      expect(sleepStatus()).toBe('stopping');
      expect(generations()).toEqual(LIVE);

      d1.exec('DROP TRIGGER refuse_sleep_commit');
      const stats = await runSessionSleepLifecycleRepair(env, new Date(Date.now() + 60 * 60_000));
      expect(stats.repaired).toBe(1);
      expect(runtimeRows()).toEqual(SLEPT_ROWS);
      const asleep = generations();
      expect(asleep.node).toEqual(expect.any(String));
      expect(asleep.node).not.toBe(LIVE.node);
      expect(asleep.workspace).not.toBe(LIVE.workspace);
      expect(await accepted('node', LIVE.node)).toBe(false);
      expect(await accepted('workspace', LIVE.workspace)).toBe(false);
    });

    // A wake whose commit failed leaves the snapshot's sleep markers in place, so the next idle
    // timeout reaches the already-committed branch, where no grant runs. It must still retire
    // what the wake minted.
    it('retires the woken runtime credentials when the wake never committed', async () => {
      await sleepOnContainerIdleTimeout();
      expect(runtimeRows()).toEqual(SLEPT_ROWS);

      const database = env.DATABASE;
      const prepare = database.prepare.bind(database);
      let refusedCommits = 0;
      Object.assign(database, {
        prepare: (query: string) => {
          if (query.includes('update "session_snapshots"') && query.includes('"restored_at" =')) {
            refusedCommits += 1;
            throw new Error('injected D1 failure');
          }
          return prepare(query);
        },
      });
      try {
        expect((await postWorkspaceAgentResume()).status).toBe(200);
      } finally {
        Object.assign(database, { prepare });
      }
      expect(refusedCommits).toBeGreaterThan(0);
      expect(runtimeRows().node).toEqual({ status: 'running', health_status: 'healthy' });
      expect(runtimeRows().snapshot).toEqual(SLEPT_ROWS.snapshot);
      const woken = generations();
      expect(woken.node).not.toBe(LIVE.node);
      expect(await accepted('node', woken.node)).toBe(true);

      await markVmAgentContainerActiveWorkEndedBestEffort(
        env,
        NODE_ID,
        'session_snapshot_complete'
      );
      await sleepOnContainerIdleTimeout();
      expect(vmAgent.running).toBe(false);
      expect(runtimeRows()).toEqual(SLEPT_ROWS);
      const asleep = generations();
      expect(asleep.node).toEqual(expect.any(String));
      expect(asleep.node).not.toBe(woken.node);
      expect(asleep.workspace).not.toBe(woken.workspace);
      expect(await accepted('node', woken.node)).toBe(false);
      expect(await accepted('workspace', woken.workspace)).toBe(false);
    });
  });

  it('preserves snapshot and creates no session or MCP token if workspace hydration is refused', async () => {
    await sleepOnContainerIdleTimeout();
    const generation = restorableGeneration();
    vmAgent.workspaceStatus = 403;
    expect((await postWorkspaceAgentResume()).status).toBeGreaterThanOrEqual(400);
    expect(vmAgent.hydratedWorkspaces).toHaveLength(1);
    expect(vmAgent.creations).toHaveLength(0);
    expect(vmAgent.requests.filter((request) => request.path === `${AGENT_PATH}/restore`)).toEqual(
      []
    );
    // Only the chain's revocation marker remains; no token record does.
    expect([...kvValues.keys()].filter((key) => key.startsWith('mcp:'))).toEqual([]);
    expect(vmAgent.running).toBe(false);
    expect(restorableGeneration()).toBe(generation);
    expect(runtimeRows().snapshot).toEqual(SLEPT_ROWS.snapshot);
  });

  it.each(['task', 'conversation'] as const)(
    'retains saved %s MCP context through real KV and session recreation',
    async (taskMode) => {
      const db = drizzle(env.DATABASE, { schema });
      const contract = await resolveSessionRuntimeContract(db, env, {
        userId: USER_ID,
        projectId: PROJECT_ID,
        agentType: 'codex',
        promptKind: taskMode,
        taskContext: { taskId: TASK_ID, taskMode },
        overrides: { permissionMode: 'default', model: 'gpt-6.1-sol', effort: 'xhigh' },
      });
      d1.prepare('UPDATE agent_sessions SET runtime_contract_json = ? WHERE id = ?').run(
        JSON.stringify(contract),
        AGENT_SESSION_ID
      );
      await captureSnapshot();
      await sleepOnContainerIdleTimeout();
      // Current task mode changed after the original session launched.
      d1.prepare("UPDATE tasks SET task_mode = 'conversation' WHERE id = ?").run(TASK_ID);
      const deliveryId = await sendFollowUp('Continue the original session.');
      expect(mailbox.getMessage(projectDataSql(), deliveryId)).toMatchObject({
        deliveryState: 'acked',
      });
      expect(vmAgent.creations).toHaveLength(1);
      const token = vmAgent.creations[0]!.mcpServers[0]!.token;
      expect(await validateMcpToken(env.KV, token, env)).toMatchObject({
        taskId: TASK_ID,
        taskMode,
        contextType: taskMode,
        workspaceId: WORKSPACE_ID,
        chatSessionId: CHAT_SESSION_ID,
        agentSessionId: AGENT_SESSION_ID,
        userId: USER_ID,
        projectId: PROJECT_ID,
      });
      expect(runtimeRows()).toEqual(AWAKE_ROWS);
    }
  );

  it('revokes freshly minted MCP token and preserves snapshot when session recreation is refused', async () => {
    await sleepOnContainerIdleTimeout();
    const generation = restorableGeneration();
    vmAgent.createStatus = 403;
    const response = await postWorkspaceAgentResume();
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(vmAgent.creations).toHaveLength(1);
    const token = vmAgent.creations[0]!.mcpServers[0]!.token;
    expect(await validateMcpToken(env.KV, token, env)).toBeNull();
    // Only the chain's revocation marker remains; no token record does.
    expect([...kvValues.keys()].filter((key) => key.startsWith('mcp:'))).toEqual([]);
    expect(vmAgent.requests.filter((request) => request.path === `${AGENT_PATH}/restore`)).toEqual(
      []
    );
    expect(vmAgent.running).toBe(false);
    expect(restorableGeneration()).toBe(generation);
    expect(runtimeRows().snapshot).toEqual(SLEPT_ROWS.snapshot);
    expect(runtimeRows().agentSession).not.toEqual(AWAKE_ROWS.agentSession);
    expect(vmAgent.prompts).toEqual([]);
  });

  // Durable delivery commits the wake it starts. These requests wake the container outside it,
  // and until the session's sleep markers clear, every checkpoint the woken agent takes is
  // discarded and the next sleep reuses the old snapshot: the work would be gone at the
  // following wake.
  describe.each([
    ['an attention answer', answerAttentionRequest, ['Ship it']],
    ['the workspace page resume', postWorkspaceAgentResume, []],
  ])('when %s wakes the slept container', (_trigger, wake, prompts) => {
    it('commits the wake, so the next checkpoint survives the next sleep', async () => {
      await sleepOnContainerIdleTimeout();
      const sleptGeneration = restorableGeneration();

      const response = await wake();

      expect(response.status).toBe(200);
      expect(vmAgent.starts).toBe(1);
      expect(vmAgent.prompts).toEqual(prompts);
      expect(runtimeRows()).toEqual(AWAKE_ROWS);
      expect(getSession(projectDataSql(), CHAT_SESSION_ID)).toMatchObject({
        status: 'active',
      });

      // The woken agent's turn ends: its checkpoint completes, which releases the prompt's
      // keepalive (the snapshot-complete route), and the container later idles into sleep.
      await captureSnapshot();
      await markVmAgentContainerActiveWorkEndedBestEffort(
        env,
        NODE_ID,
        'session_snapshot_complete'
      );
      const checkpoint = restorableGeneration();
      expect(checkpoint).not.toBe(sleptGeneration);
      await sleepOnContainerIdleTimeout();

      expect(runtimeRows()).toEqual(SLEPT_ROWS);
      expect(restorableGeneration()).toBe(checkpoint);
    });
  });

  // Control: only a wake from sleep is committed. A crash recovery of a session that never slept
  // leaves the session's status alone, since `wakeSession` would also revive a failed one.
  describe('a sleep episode that ended blocked', () => {
    // An Instant session has no transcript-and-Git fallback, so a bounded episode whose
    // snapshots kept failing ends blocked (`session-sleep-fallback.ts`). The container's
    // own idle timeout holds a complete checkpoint here, yet must leave the episode to the
    // person: reopening it would start another bounded episode on every idle timeout.
    async function endEpisodeBlocked(): Promise<void> {
      // The sweep ends an episode against the row state it observed.
      const observed = d1
        .prepare(
          `SELECT sleep_status AS sleepStatus, sleep_episode_failures AS failures
             FROM session_snapshots WHERE chat_session_id = ?`
        )
        .get(CHAT_SESSION_ID) as { sleepStatus: string | null; failures: number | null };
      await expect(
        endSessionSleepEpisodeBlocked(env, {
          chatSessionId: CHAT_SESSION_ID,
          reason: 'unsupported_runtime',
          trigger: 'attempt_budget',
          lastError: 'Workspace snapshot completion was not durably verified',
          expected: {
            kind: 'observed',
            sleepStatus: observed.sleepStatus,
            sleepEpisodeFailures: observed.failures ?? 0,
          },
        })
      ).resolves.toBe(true);
    }

    function episode() {
      return d1
        .prepare(
          `SELECT sleep_status, sleeping_at IS NOT NULL AS asleep,
                  json_extract(sleep_fallback_json, '$.outcome') AS outcome
             FROM session_snapshots WHERE chat_session_id = ?`
        )
        .get(CHAT_SESSION_ID);
    }

    it('is left for the person by the container idle timeout', async () => {
      await endEpisodeBlocked();
      const renewActivityTimeout = vi.fn(async () => {});
      Object.assign(container, { renewActivityTimeout });

      await sleepOnContainerIdleTimeout();

      // The container stayed up and re-armed its idle timer instead of sleeping.
      expect(vmAgent.running).toBe(true);
      expect(renewActivityTimeout).toHaveBeenCalledOnce();
      expect(runtimeRows().workspace).toEqual({ status: 'running' });
      expect(episode()).toEqual({ sleep_status: 'terminal_failed', asleep: 0, outcome: 'blocked' });
    });

    it('is reopened when the person asks to sleep', async () => {
      await endEpisodeBlocked();

      await sleepThroughSessionSleep();

      expect(vmAgent.running).toBe(false);
      expect(runtimeRows()).toEqual(SLEPT_ROWS);
      expect(episode()).toEqual({ sleep_status: 'sleeping', asleep: 1, outcome: null });
    });
  });

  describe('when an important file does not fit in the checkpoint', () => {
    const QUESTION = /^This chat is idle and SAM is about to put it to sleep\./;

    beforeEach(async () => {
      checkpoint = {
        leftOut: [
          {
            path: '/workspaces/repo/model.bin',
            reason: 'did not fit in the save',
            sizeBytes: 300 * 1024 * 1024,
            files: 1,
            important: true,
          },
        ],
      };
      Object.assign(container, { renewActivityTimeout: vi.fn(async () => {}) });
      await captureSnapshot();
    });

    it('asks the awake agent at the idle timeout, and sleeps at the next one', async () => {
      await sleepOnContainerIdleTimeout();
      expect(vmAgent.running).toBe(true);
      expect(runtimeRows().workspace).toEqual({ status: 'running' });

      await runDeliveryAlarm();
      expect(vmAgent.prompts).toEqual([expect.stringMatching(QUESTION)]);
      expect(vmAgent.starts).toBe(0);

      // The agent does nothing about it, and its turn ends.
      await captureSnapshot();
      await markVmAgentContainerActiveWorkEndedBestEffort(
        env,
        NODE_ID,
        'session_snapshot_complete'
      );
      await sleepOnContainerIdleTimeout();
      expect(vmAgent.running).toBe(false);
      expect(runtimeRows()).toEqual(SLEPT_ROWS);
      await runDeliveryAlarm();
      expect(vmAgent.prompts).toHaveLength(1);
    });

    it('never wakes a chat to ask, and does not hold up the next message', async () => {
      await sleepOnContainerIdleTimeout();
      // The question is still queued when a person presses Sleep.
      await sleepThroughSessionSleep();
      expect(runtimeRows()).toEqual(SLEPT_ROWS);

      await runDeliveryAlarm();

      expect(vmAgent.starts).toBe(0);
      expect(runtimeRows()).toEqual(SLEPT_ROWS);
      expect(vmAgent.prompts).toEqual([]);
      expect(wakeFailures()).toEqual({ markers: [], messages: [] });

      await sendFollowUp('Pick up where you left off.');
      expect(vmAgent.starts).toBe(1);
      expect(vmAgent.prompts).toEqual(['Pick up where you left off.']);
    });
  });

  describe('after a sleep that saved the repository but not the conversation', () => {
    const COMMIT = 'a'.repeat(40);

    beforeEach(async () => {
      const db = drizzle(env.DATABASE, { schema });
      const prepared = await prepareSessionSnapshot(db, env, {
        workspaceId: WORKSPACE_ID,
        nodeId: NODE_ID,
        projectId: PROJECT_ID,
        userId: USER_ID,
        chatSessionId: CHAT_SESSION_ID,
        agentSessionId: AGENT_SESSION_ID,
        runtime: 'cf-container',
      });
      await env.R2.put(prepared.keys.wip, 'work');
      await completeSessionSnapshot(db, env, {
        workspaceId: WORKSPACE_ID,
        chatSessionId: CHAT_SESSION_ID,
        agentSessionId: AGENT_SESSION_ID,
        runtime: 'cf-container',
        baseCommit: COMMIT,
        status: 'degraded',
        degradation: 'home-skipped',
        captureGeneration: prepared.generation,
        artifactSha256: { wipSha256: HOME_SHA256 },
        manifest: {
          version: 1,
          chatSessionId: CHAT_SESSION_ID,
          workspaceId: WORKSPACE_ID,
          status: 'degraded',
          degradation: 'home-skipped',
          baseCommit: COMMIT,
          git: { branch: 'main', upstream: null, remote: null, detached: false },
          skipped: [{ path: '~/.claude/projects/-w/a.jsonl', reason: 'snapshot budget exhausted' }],
          artifacts: { wip: { sizeBytes: 4, sha256: HOME_SHA256 } },
          createdAt: new Date().toISOString(),
        },
        artifactSizes: { wipBytes: 4 },
      });
      // Three complete saves have failed, so the next sweep ends the bounded episode.
      d1.prepare(
        `UPDATE session_snapshots SET sleep_status = 'failed', sleep_episode_failures = 3,
                sleep_episode_started_at = ?, sleep_after = ? WHERE chat_session_id = ?`
      ).run(new Date().toISOString(), new Date().toISOString(), CHAT_SESSION_ID);
      await expect(
        runSessionSleepFallback(env, {
          workspaceId: WORKSPACE_ID,
          userId: USER_ID,
          chatSessionId: CHAT_SESSION_ID,
          claimId: 'fallback-claim',
          trigger: 'attempt_budget',
          lastError: null,
        })
      ).resolves.toBe('slept');
      expect(runtimeRows()).toEqual(SLEPT_ROWS);
    });

    it('restores the repository and starts a fresh agent that knows what is missing', async () => {
      // The VM agent restored every saved file, but there is no agent session to resume.
      vmAgent.restoreAnswer = {
        status: 'degraded',
        restoredParts: { home: true, repository: true },
      };

      await sendFollowUp('Pick up where you left off.');

      expect(vmAgent.requests.filter(({ path }) => path === `${AGENT_PATH}/restore`)).toHaveLength(
        1
      );
      expect(vmAgent.freshStarts).toHaveLength(1);
      expect(vmAgent.freshStarts[0]?.initialPrompt).toContain(
        `SAM restored commit ${COMMIT} on branch main with the uncommitted changes`
      );
      expect(vmAgent.prompts).toEqual(['Pick up where you left off.']);
      expect(wakeFailures()).toEqual({ markers: [], messages: [] });
      expect(runtimeRows()).toEqual(AWAKE_ROWS);
    });

    // Idea 01MB1T41694KACJRHEJ6ZA4E5B: the person's message that wakes the chat is answered once. The
    // test above is an agent that predates queued-prompt starts, which still answers it twice.
    it("answers the message that woke it once, as the fresh agent's first prompt", async () => {
      vmAgent.queuedPromptStart = true;
      vmAgent.restoreAnswer = {
        status: 'degraded',
        restoredParts: { home: true, repository: true },
      };

      const deliveryId = await sendFollowUp('Pick up where you left off.');

      // Liveness: the fresh agent was started, carrying the message and the recovery text.
      expect(vmAgent.freshStarts).toHaveLength(1);
      expect(vmAgent.freshStarts[0]).toMatchObject({
        initialPrompt: 'Pick up where you left off.',
        deliveryId,
        queuedPrompt: true,
      });
      const answers = [
        ...vmAgent.freshStarts.map((start) => start.initialPrompt),
        ...vmAgent.prompts,
      ];
      expect(answers).toEqual(['Pick up where you left off.']);
      expect(mailbox.getMessage(projectDataSql(), deliveryId)).toMatchObject({
        deliveryState: 'acked',
      });
      expect(wakeFailures()).toEqual({ markers: [], messages: [] });
      expect(runtimeRows()).toEqual(AWAKE_ROWS);
    });

    it('does not claim a restored repository when the restore lost it', async () => {
      vmAgent.restoreAnswer = {
        status: 'degraded',
        restoredParts: { home: true, repository: false },
      };

      await sendFollowUp('Pick up where you left off.');

      // An ordinary failed restore: it is tried again before anything starts fresh.
      expect(vmAgent.requests.some(({ path }) => path === `${AGENT_PATH}/restore`)).toBe(true);
      expect(vmAgent.freshStarts).toEqual([]);
    });
  });

  it('leaves a never-slept session alone when its crashed container recovers', async () => {
    sessions.failSession(projectDataSql(), CHAT_SESSION_ID);
    vmAgent.stop();
    await container.onStop({ exitCode: 1, reason: 'exit' });

    const response = await postWorkspaceAgentResume();

    expect(response.status).toBe(200);
    // Liveness: the crashed container did recover.
    expect(vmAgent.starts).toBe(1);
    expect(runtimeRows().node).toEqual(AWAKE_ROWS.node);
    expect(getSession(projectDataSql(), CHAT_SESSION_ID)).toMatchObject({
      status: 'failed',
    });
  });

  // A recovery's first write marks the node `unhealthy`. That marks a runtime being brought
  // back by its next request, so a message must be that request, not be refused for good.
  describe('a message sent while an awake container recovers', () => {
    const RECOVERING_ROWS = {
      node: { status: 'recovery', health_status: 'unhealthy' },
      workspace: { status: 'recovery' },
      agentSession: { status: 'recovery' },
    };

    async function crashContainer(): Promise<void> {
      vmAgent.stop();
      await container.onStop({ exitCode: 1, reason: 'exit' });
    }

    /** A request got no answer, and neither did the question whether the agent is there. */
    async function loseRequest(): Promise<void> {
      env.NODE_AGENT_BACKGROUND_REQUEST_TIMEOUT_MS = '50';
      vmAgent.hung = true;
      await container.markRequestInterrupted({ method: 'POST', errorName: 'request_timeout' });
      vmAgent.hung = false;
    }

    /** The delivery's next attempt, without waiting out its backoff. */
    async function runNextAttempt(deliveryId: string): Promise<void> {
      projectDataSql().exec(
        `UPDATE session_inbox SET next_attempt_at = 0 WHERE id = ? AND delivery_state = 'retry_wait'`,
        deliveryId
      );
      await runDeliveryAlarm();
    }

    it.each([
      ['its container crashed', crashContainer],
      ['a request to it was lost', loseRequest],
    ])(
      'restores the container and answers the message once after %s',
      async (_cause, interrupt) => {
        await interrupt();
        expect(runtimeRows()).toMatchObject(RECOVERING_ROWS);

        const deliveryId = await sendFollowUp('Are you still there?');

        expect(mailbox.getMessage(projectDataSql(), deliveryId)).toMatchObject({
          deliveryState: 'acked',
        });
        expect(vmAgent.starts).toBe(1);
        expect(vmAgent.prompts).toEqual(['Are you still there?']);
        expect(runtimeRows()).toEqual(AWAKE_ROWS);
        expect(wakeFailures()).toEqual({ markers: [], messages: [] });
      }
    );

    // A restored container reports its node and its workspace ready, each on its own, before its
    // session is restored. A failed restore leaves whichever of those rows arrived.
    describe.each<[string, ReadyCall[]]>([
      ['reported itself ready', []],
      ['reported only its node ready', ['workspace']],
      ['reported only its workspace ready', ['node']],
      ['reported nothing ready', ['node', 'workspace']],
    ])('after a restore failed in a container that %s', (_reported, lostCalls) => {
      beforeEach(async () => {
        for (const call of lostCalls) vmAgent.lostReadyCalls.add(call);
        await crashContainer();
        vmAgent.restoreAnswer = { status: 'failed' };
      });

      it('answers the message once when the next restore succeeds', async () => {
        const deliveryId = await sendFollowUp('Are you still there?');
        expect(mailbox.getMessage(projectDataSql(), deliveryId)).toMatchObject({
          deliveryState: 'retry_wait',
        });
        expect(runtimeRows()).toMatchObject({
          node: { status: lostCalls.includes('node') ? 'recovery' : 'running' },
          workspace: { status: lostCalls.includes('workspace') ? 'recovery' : 'running' },
          agentSession: { status: 'recovery' },
        });

        vmAgent.restoreAnswer = { status: 'restored', degradation: 'none', skipped: [] };
        await runNextAttempt(deliveryId);

        expect(mailbox.getMessage(projectDataSql(), deliveryId)).toMatchObject({
          deliveryState: 'acked',
        });
        expect(vmAgent.starts).toBe(2);
        expect(vmAgent.prompts).toEqual(['Are you still there?']);
        expect(runtimeRows()).toEqual(AWAKE_ROWS);
      });

      it('stops waiting, visibly, once the recovery is exhausted', async () => {
        const deliveryId = await sendFollowUp('Are you still there?');
        await runNextAttempt(deliveryId);
        await runNextAttempt(deliveryId);

        expect(mailbox.getMessage(projectDataSql(), deliveryId)).toMatchObject({
          deliveryState: 'failed',
        });
        // Both attempts the recovery allows, and no more.
        expect(vmAgent.starts).toBe(DEFAULT_CF_CONTAINER_RECOVERY_MAX_ATTEMPTS);
        expect(vmAgent.prompts).toEqual([]);
        expect(runtimeRows()).toMatchObject({
          node: { status: 'error' },
          workspace: { status: 'error' },
          agentSession: { status: 'error' },
        });
        expect(d1.prepare('SELECT status FROM tasks WHERE id = ?').get(TASK_ID)).toEqual({
          status: 'failed',
        });
      });
    });

    // The Durable Object can restart while its container keeps running.
    it('stops the container when the Durable Object restarted during the last restore', async () => {
      const askForCapabilities = () =>
        container.proxyHttp(new Request(`http://localhost${CAPABILITIES_PATH}`), 8080);
      await crashContainer();
      vmAgent.restoreAnswer = { status: 'failed' };
      expect((await askForCapabilities()).ok).toBe(false);
      vmAgent.restoreGate = new Promise<void>(() => {});
      const restoring = new Promise<void>((resolve) => (vmAgent.onRestore = resolve));
      void askForCapabilities();
      await restoring;
      container = containerObject();
      expect(vmAgent.running).toBe(true);
      expect(vmAgent.starts).toBe(DEFAULT_CF_CONTAINER_RECOVERY_MAX_ATTEMPTS);

      expect((await askForCapabilities()).ok).toBe(false);

      expect(vmAgent.running).toBe(false);
      expect(runtimeRows()).toMatchObject({
        node: { status: 'error' },
        workspace: { status: 'error' },
        agentSession: { status: 'error' },
      });
    });

    it('does not start the container for a caller that may not wake it', async () => {
      await crashContainer();

      expect(
        await resolveVmPromptDeliveryTarget(
          env,
          PROJECT_ID,
          CHAT_SESSION_ID,
          undefined,
          async () => null,
          { allowWake: false }
        )
      ).toEqual({ kind: 'retry', reason: 'session_not_awake' });
      expect(vmAgent.starts).toBe(0);
    });

    it('holds the message while a sleep owns the session', async () => {
      await crashContainer();
      d1.prepare(
        `UPDATE session_snapshots SET sleep_status = 'preparing', sleep_claimed_at = ?
          WHERE chat_session_id = ?`
      ).run(new Date().toISOString(), CHAT_SESSION_ID);

      const deliveryId = await sendFollowUp('Are you still there?');

      expect(mailbox.getMessage(projectDataSql(), deliveryId)).toMatchObject({
        deliveryState: 'retry_wait',
        lastError: 'Session is going to sleep (preparing)',
      });
      expect(vmAgent.starts).toBe(0);
    });

    // Controls: only a recovery in progress is waited for.
    it.each([
      ['its workspace was stopped', `UPDATE workspaces SET status = 'stopped'`, 'terminal_target'],
      ['its recovery failed', `UPDATE workspaces SET status = 'error'`, 'terminal_target'],
      [
        'its deletion was confirmed',
        `UPDATE workspaces SET runtime_deletion_confirmed_at = '2026-12-29T00:00:00.000Z'`,
        'terminal_target',
      ],
      ['its node was deleted', `UPDATE nodes SET status = 'deleted'`, 'dead_target'],
      ['its node is a rented VM', `UPDATE nodes SET runtime = 'vm'`, 'dead_target'],
      [
        'its node is an unhealthy rented VM that reads running',
        `UPDATE nodes SET runtime = 'vm', status = 'running'`,
        'dead_target',
      ],
      ['its agent ended', `UPDATE agent_sessions SET status = 'stopped'`, 'terminal_target'],
      [
        'its node is unhealthy without a recovery',
        `UPDATE nodes SET status = 'running'; UPDATE workspaces SET status = 'running';
         UPDATE agent_sessions SET status = 'running'`,
        'dead_target',
      ],
    ])('still refuses the message at once when %s', async (_gone, sql, terminalReason) => {
      await crashContainer();
      d1.exec(sql);

      const deliveryId = await sendFollowUp('Are you still there?');

      expect(mailbox.getMessage(projectDataSql(), deliveryId)).toMatchObject({
        deliveryState: 'failed',
        terminalReason,
      });
      expect(vmAgent.starts).toBe(0);
      expect(vmAgent.prompts).toEqual([]);
    });
  });

  it('does not refuse a follow-up that resolves its target while the wake is in flight', async () => {
    await sleepOnContainerIdleTimeout();
    let releaseRestore!: () => void;
    vmAgent.restoreGate = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    // The first follow-up starts the in-place wake; its restore is held open.
    const first = acceptFollowUp('First follow-up');
    const firstAttempt = runDeliveryAlarm();
    await Promise.race([
      vmAgent.restoreStarted,
      firstAttempt.then(() => {
        throw new Error(
          `The first follow-up ended before any wake began: ${JSON.stringify(
            mailbox.getMessage(projectDataSql(), first)
          )}`
        );
      }),
    ]);
    // Midpoint: the container reported itself ready, but its session is not restored yet.
    expect(runtimeRows()).toMatchObject({
      node: { status: 'running', health_status: 'healthy' },
      workspace: { status: 'running' },
      agentSession: { status: 'recovery' },
      snapshot: { sleep_status: 'sleeping', asleep: 1 },
    });

    // Admission keeps the second original prompt queued behind the first preparing
    // attempt while its runtime wakes. It cannot overtake or submit concurrently.
    const second = acceptFollowUp('Second follow-up');
    await runDeliveryAlarm();
    expect(mailbox.getMessage(projectDataSql(), second)).toMatchObject({
      deliveryState: 'queued',
      deliveryAttempts: 0,
    });
    releaseRestore();
    await firstAttempt;
    await runDeliveryAlarm();

    expect(wakeFailures()).toEqual({ markers: [], messages: [] });
    expect(vmAgent.starts).toBe(1);
    expect(vmAgent.prompts).toEqual(['First follow-up', 'Second follow-up']);
    for (const deliveryId of [first, second]) {
      expect(mailbox.getMessage(projectDataSql(), deliveryId)).toMatchObject({
        deliveryState: 'acked',
      });
    }
  });

  // Control: the wake must still be refused, visibly, when the runtime is really gone —
  // otherwise the suite passes with the refusal deleted outright.
  it.each([
    ['its node row was removed', () => d1.prepare(`DELETE FROM nodes WHERE id = ?`).run(NODE_ID)],
    [
      'node cleanup is tearing its container down',
      () =>
        d1
          .prepare(`UPDATE nodes SET status = 'destroying', health_status = 'stale' WHERE id = ?`)
          .run(NODE_ID),
    ],
    [
      'node cleanup destroyed its container',
      () =>
        d1
          .prepare(`UPDATE nodes SET status = 'deleted', health_status = 'stale' WHERE id = ?`)
          .run(NODE_ID),
    ],
    [
      'its workspace deletion was confirmed',
      () =>
        d1
          .prepare(`UPDATE workspaces SET runtime_deletion_confirmed_at = ? WHERE id = ?`)
          .run(new Date().toISOString(), WORKSPACE_ID),
    ],
  ])('still reports a slept container as unavailable when %s', async (_gone, destroy) => {
    await sleepOnContainerIdleTimeout();
    destroy();

    const deliveryId = await sendFollowUp('Are you still there?');

    expect(mailbox.getMessage(projectDataSql(), deliveryId)).toMatchObject({
      deliveryState: 'failed',
      terminalReason: 'wake_refused',
    });
    expect(wakeFailures()).toEqual({
      markers: [
        {
          kind: 'error',
          assignee: USER_ID,
          // An Instant chat wakes when it gets a message: no Wake button.
          spec: JSON.stringify({
            type: 'actions',
            actions: [{ id: 'open_chat', label: 'Open chat' }],
          }),
        },
      ],
      messages: [
        {
          content:
            'Wake failed: The sleeping container runtime is gone and cannot wake in place. Your message and this conversation are saved: fork this chat or start a new one to continue. (container_runtime_unavailable)',
        },
      ],
    });
    expect(vmAgent.starts).toBe(0);
    expect(vmAgent.prompts).toEqual([]);
  });

  // SAM waits only so long for an answer. That limit says nothing about the container: its agent
  // may be busy, for example with the save it makes after each turn.
  describe('a request that takes longer than SAM waits', () => {
    const LIMIT_MS = 50;
    /** The runtime as it was, still working. */
    const UNDISTURBED = {
      node: AWAKE_ROWS.node,
      workspace: AWAKE_ROWS.workspace,
      agentSession: AWAKE_ROWS.agentSession,
    };
    const RECOVERING = {
      node: { status: 'recovery', health_status: 'unhealthy' },
      workspace: { status: 'recovery' },
      agentSession: { status: 'recovery' },
    };
    let answer: () => void;

    beforeEach(() => {
      env.NODE_AGENT_BACKGROUND_REQUEST_TIMEOUT_MS = String(LIMIT_MS);
      env.NODE_AGENT_REQUEST_TIMEOUT_MS = String(LIMIT_MS);
      env.PROMPT_DELIVERY_BACKGROUND_TIMEOUT_MS = String(LIMIT_MS);
    });

    function answerLate(path: string): void {
      vmAgent.slow.set(path, new Promise((resolve) => (answer = resolve)));
    }

    afterEach(() => answer?.());

    it('leaves the container alone when a stop signal is slow', async () => {
      answerLate('/cancel');

      const response = await postChatAction('cancel');

      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({
        message: expect.stringContaining('Failed to cancel prompt'),
      });
      expect(vmAgent.requests.map((request) => request.path)).toEqual(
        expect.arrayContaining([`${AGENT_PATH}/cancel`, '/health'])
      );
      expect(runtimeRows()).toMatchObject(UNDISTURBED);
      // The same container goes on: the next message needs no restart.
      vmAgent.slow.clear();
      await sendFollowUp('Carry on');
      expect(vmAgent.prompts).toEqual(['Carry on']);
      expect(vmAgent.starts).toBe(0);
    });

    it('leaves the container alone when it is slow to accept a sleep, and sleeps when asked again', async () => {
      answerLate('/hibernate');

      const refused = await postChatAction('sleep');

      expect(refused.status, await refused.clone().text()).toBe(409);
      expect(await refused.json()).toMatchObject({
        message: expect.stringContaining('may still be saving'),
      });
      expect(runtimeRows()).toMatchObject(UNDISTURBED);
      expect(vmAgent.running).toBe(true);

      vmAgent.slow.clear();
      const accepted = await postChatAction('sleep');
      expect(accepted.status, await accepted.clone().text()).toBe(200);
      expect(runtimeRows()).toEqual(SLEPT_ROWS);
      expect(vmAgent.starts).toBe(0);
    });

    it('delivers a message once when the answer to it is slow', async () => {
      vmAgent.lateAnswer = new Promise((resolve) => (answer = resolve));

      const deliveryId = await sendFollowUp('Carry on');

      expect(mailbox.getMessage(projectDataSql(), deliveryId)).toMatchObject({
        deliveryState: 'acked',
      });
      await runDeliveryAlarm();
      expect(vmAgent.prompts).toEqual(['Carry on']);
      expect(runtimeRows()).toMatchObject(UNDISTURBED);
      expect(vmAgent.starts).toBe(0);
    });

    it('archives a chat whose agent is slow to stop its turn', async () => {
      answerLate('/cancel');
      answerLate('/stop');

      const response = await postChatAction('stop');

      expect(response.status, await response.clone().text()).toBe(200);
      expect(runtimeRows()).toEqual(ARCHIVED_ROWS);
      expect(vmAgent.running).toBe(false);
      expect(vmAgent.starts).toBe(0);
    });

    it.each([
      ['answers nothing at all', () => void (vmAgent.hung = true)],
      [
        'is gone, with the request still open',
        () => {
          answerLate('/cancel');
          vmAgent.onRequest = () => vmAgent.stop();
        },
      ],
    ])('still recovers a container that %s', async (_state, arrange) => {
      arrange();

      const startedAt = Date.now();
      const response = await postChatAction('cancel');

      expect(response.status).toBe(500);
      expect(Date.now() - startedAt).toBeLessThan(20 * LIMIT_MS);
      expect(runtimeRows()).toMatchObject(RECOVERING);
    });
  });

  it.each([
    ['leaves a newer container alone', 'incarnation-0', AWAKE_ROWS.node],
    ['ends its own', 'incarnation-1', { status: 'error', health_status: 'unhealthy' }],
  ])('a recovery that gives up late %s', async (_effect, runtimeIncarnationId, node) => {
    await persistRuntimeRecoveryFailed(env, {
      nodeId: NODE_ID,
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      chatSessionId: CHAT_SESSION_ID,
      agentSessionId: AGENT_SESSION_ID,
      runtimeIncarnationId,
    });

    expect(runtimeRows()).toMatchObject({
      node,
      workspace: { status: node.status },
      agentSession: { status: node.status },
    });
  });

  // The stop and cancel routes only signal a live agent. A request to a slept container
  // would restore it from its snapshot first: on staging, archiving a slept Instant session
  // woke it, and the wake raced the stop's own teardown into a 500.
  describe('stop and cancel on a slept session', () => {
    it('archives the session without waking its container', async () => {
      await sleepOnContainerIdleTimeout();
      expect(runtimeRows()).toEqual(SLEPT_ROWS);

      const response = await postChatAction('stop');

      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toEqual({ status: 'stopped', workspaceDeleted: true });
      expect(vmAgent.starts).toBe(0);
      expect(vmAgent.signals).toEqual([]);
      // Liveness: the real teardown ran to the end.
      expect(runtimeRows(), JSON.stringify(runtimeRows())).toEqual(ARCHIVED_ROWS);
      expect(getSession(projectDataSql(), CHAT_SESSION_ID)).toMatchObject({
        status: 'stopped',
      });
      // The end is stored, and only then the object is unloaded.
      await vi.waitFor(() => expect(unloads).toBe(1), { timeout: 3_000 });
      expect(containerStorage.get('lifecycleStatus')).toBe('stopped');
      expect(alarms).toEqual(['deleted']);
    });

    it('archives it without waking its container when its end is stored only by an alarm', async () => {
      await sleepOnContainerIdleTimeout();
      const store = vi
        .spyOn(container as unknown as { markRuntimeEnded(): Promise<void> }, 'markRuntimeEnded')
        .mockRejectedValueOnce(new Error('storage is away'));

      expect((await postChatAction('stop')).status).toBe(200);

      // A sleeping chat has no alarm, so the failed unload sets one.
      await vi.waitFor(() => expect(alarms).toEqual(['set']), { timeout: 3_000 });
      expect(unloads).toBe(0);
      await container.alarm();
      await vi.waitFor(() => expect(unloads).toBe(1), { timeout: 3_000 });

      expect(store).toHaveBeenCalledTimes(2);
      expect(alarms).toEqual(['set', 'deleted', 'deleted']);
      expect(containerStorage.get('lifecycleStatus')).toBe('stopped');
      expect(vmAgent.starts).toBe(0);
      expect(vmAgent.running).toBe(false);
      expect(runtimeRows(), JSON.stringify(runtimeRows())).toEqual(ARCHIVED_ROWS);
    });

    it('archives the conversation without destroying another project member’s compute or backups', async () => {
      await sleepOnContainerIdleTimeout();
      d1.prepare(
        `INSERT INTO users(id, name, email) VALUES ('other-owner', 'Other', 'other@example.test')`
      ).run();
      d1.prepare(`UPDATE nodes SET user_id='other-owner' WHERE id=?`).run(NODE_ID);
      d1.prepare(`UPDATE workspaces SET user_id='other-owner' WHERE id=?`).run(WORKSPACE_ID);
      d1.prepare(`UPDATE tasks SET user_id='other-owner' WHERE id=?`).run(TASK_ID);
      d1.prepare(`UPDATE session_snapshots SET user_id='other-owner' WHERE chat_session_id=?`).run(
        CHAT_SESSION_ID
      );
      const before = runtimeRows();
      const backup = d1.prepare('SELECT * FROM session_snapshots').get();
      const removeBackup = vi.spyOn(env.R2, 'delete');
      const response = await postChatAction('stop');
      expect(response.status, await response.clone().text()).toBe(200);
      expect(getSession(projectDataSql(), CHAT_SESSION_ID)).toMatchObject({ status: 'stopped' });
      expect(runtimeRows()).toEqual(before);
      expect(d1.prepare('SELECT * FROM session_snapshots').get()).toEqual(backup);
      expect(removeBackup).not.toHaveBeenCalled();
      expect(vmAgent.starts).toBe(0);
      expect(vmAgent.signals).toEqual([]);
    });

    it('answers a cancel with nothing in flight without waking its container', async () => {
      await sleepOnContainerIdleTimeout();

      const response = await postChatAction('cancel');

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        status: 'idle',
        message: 'No prompt in flight to cancel',
      });
      expect(vmAgent.starts).toBe(0);
      expect(vmAgent.signals).toEqual([]);
      expect(runtimeRows()).toEqual(SLEPT_ROWS);
    });

    // Restarting a container that is there and never answers takes minutes, and holds the lock
    // that its teardown needs.
    describe('while its container does not answer', () => {
      const LIMIT_MS = 50;
      const ARCHIVED_RUNTIME = {
        node: ARCHIVED_ROWS.node,
        workspace: undefined,
        agentSession: ARCHIVED_ROWS.agentSession,
      };

      async function send(method: string, path: string): Promise<Response> {
        return routesApp().request(path, { method }, env, {
          waitUntil: (promise: Promise<unknown>) => background.push(promise),
          passThroughOnException: () => {},
          props: {},
        } as unknown as ExecutionContext);
      }

      async function answerWithin(
        end: () => Promise<Response>,
        limitMs: number
      ): Promise<number | string> {
        return Promise.race([
          end().then((response) => response.status),
          new Promise<string>((resolve) => setTimeout(() => resolve('no answer'), limitMs)),
        ]);
      }

      beforeEach(async () => {
        env.NODE_AGENT_BACKGROUND_REQUEST_TIMEOUT_MS = String(LIMIT_MS);
        vmAgent.hung = true;
      });

      async function goToRecovery(): Promise<void> {
        await container.markRequestInterrupted({ method: 'POST', errorName: 'request_timeout' });
        expect(runtimeRows()).toMatchObject({ node: { status: 'recovery' } });
      }

      it('the signals of a stop start no recovery', async () => {
        const recovery = vi.spyOn(container, 'markRequestInterrupted');

        expect(await answerWithin(() => postChatAction('stop'), 3_000)).toBe(200);

        // The agent was asked, gave no answer, and nothing tried to bring it back.
        expect(vmAgent.requests.map((request) => request.path)).toContain(`${AGENT_PATH}/cancel`);
        expect(recovery).not.toHaveBeenCalled();
        expect(vmAgent.waits).toBe(0);
        expect(runtimeRows()).toMatchObject(ARCHIVED_RUNTIME);
      });

      it('a start that was about to begin does not bring the container back', async () => {
        await goToRecovery();
        let begin!: () => void;
        const held = new Promise<void>((resolve) => {
          begin = resolve;
        });
        const beforeStart = vi
          .spyOn(
            container as unknown as { assertSourceTaskGuard(): Promise<void> },
            'assertSourceTaskGuard'
          )
          .mockImplementationOnce(() => held);
        const wake = container.resumeRuntime();
        await vi.waitFor(() => expect(beforeStart).toHaveBeenCalled());

        await container.destroyForUser();
        begin();

        expect(await wake).toMatchObject({ ok: false, status: 'stopped' });
        expect(vmAgent.starts).toBe(0);
        expect(vmAgent.running).toBe(false);
      });

      it('a start that ends as the chat ends does not undo the end', async () => {
        await goToRecovery();
        let answer!: () => void;
        const held = new Promise<void>((resolve) => {
          answer = resolve;
        });
        // The agent answers at last, so this start succeeds although the chat is being ended.
        const starting = vi
          .spyOn(Container.prototype, 'startAndWaitForPorts')
          .mockImplementationOnce(async () => {
            await held;
            vmAgent.hung = false;
          });
        const startsBefore = starting.mock.calls.length;
        const wake = container.resumeRuntime();
        await vi.waitFor(() => expect(starting.mock.calls.length).toBe(startsBefore + 1));

        const end = container.destroyForUser();
        await new Promise((resolve) => setTimeout(resolve, LIMIT_MS));
        // The end waits for the start: they share the lock.
        expect(vmAgent.running).toBe(true);
        answer();
        await end;

        expect(await wake).toMatchObject({ ok: false });
        expect(vmAgent.running).toBe(false);
        expect(containerStorage.get('lifecycleStatus')).toMatch(/^stopp(ing|ed)$/);
        expect(containerStorage.has('runtimeRecovery')).toBe(false);
      });

      const REQUESTS: [string, () => Promise<Response>][] = [
        ['the stop request', () => postChatAction('stop')],
        [
          'the archive button',
          () => send('POST', `/api/projects/${PROJECT_ID}/tasks/${TASK_ID}/close`),
        ],
        ['deleting its workspace', () => send('DELETE', `/api/workspaces/${WORKSPACE_ID}`)],
      ];

      it.each(REQUESTS)('%s ends the chat without restarting the container', async (_name, end) => {
        await goToRecovery();
        expect(await answerWithin(end, 3_000)).toBe(200);

        expect(vmAgent.waits).toBe(0);
        expect(vmAgent.running).toBe(false);
        expect(runtimeRows()).toMatchObject(ARCHIVED_RUNTIME);
      });

      it.each(REQUESTS)('%s ends a restart in progress, for good', async (_name, end) => {
        await goToRecovery();
        const wake = container.resumeRuntime();
        await vi.waitFor(() => expect(vmAgent.waits).toBe(1));

        expect(await answerWithin(end, 3_000)).toBe(200);

        expect(await wake).toMatchObject({ ok: false, status: 'stopped' });
        expect(vmAgent.running).toBe(false);
        expect(vmAgent.starts).toBe(0);
        expect(runtimeRows()).toMatchObject(ARCHIVED_RUNTIME);

        // The alarm after the end stores it, and is the last one. Then the object is unloaded.
        expect(unloads).toBe(0);
        await container.alarm();
        expect(containerStorage.get('lifecycleStatus')).toBe('stopped');
        expect(alarms).toEqual(['deleted']);
        await vi.waitFor(() => expect(unloads).toBe(1), { timeout: 3_000 });
        expect(runtimeRows()).toMatchObject(ARCHIVED_RUNTIME);
      });
    });

    // Controls: a live agent is still signalled, or these pass with the signals deleted.
    it('still signals a live agent before archiving it', async () => {
      const response = await postChatAction('stop');

      expect(response.status, await response.clone().text()).toBe(200);
      expect(vmAgent.signals).toEqual([`${AGENT_PATH}/cancel`, `${AGENT_PATH}/stop`]);
      // The container DO destroys it. The in-container physical-deletion route cannot prove
      // ownership (the standalone agent has no node identity env) and answered 409 on staging,
      // so the deletion must not depend on it.
      expect(vmAgent.requests.map((request) => request.path)).not.toContain(
        `/workspaces/${WORKSPACE_ID}/physical-deletion`
      );
      expect(vmAgent.running).toBe(false);
      expect(runtimeRows(), JSON.stringify(runtimeRows())).toEqual(ARCHIVED_ROWS);
    });

    it('still forwards a cancel to a live agent', async () => {
      const response = await postChatAction('cancel');

      expect(response.status).toBe(200);
      expect(vmAgent.signals).toEqual([`${AGENT_PATH}/cancel`]);
    });

    it('leaves the container asleep when the workspace page stops the slept agent', async () => {
      await sleepOnContainerIdleTimeout();

      const response = await postWorkspaceAgentAction('stop');

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'sleeping' });
      expect(vmAgent.starts).toBe(0);
      expect(vmAgent.signals).toEqual([]);
      expect(runtimeRows()).toEqual(SLEPT_ROWS);
    });

    // Controls for the workspace page: a live agent is stopped, and an orphaned agent
    // session that is merely not `running` still gets the stop its process may need.
    it('still stops a live agent from the workspace page', async () => {
      const response = await postWorkspaceAgentAction('stop');

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'stopped' });
      expect(vmAgent.signals).toEqual([`${AGENT_PATH}/stop`]);
    });

    // The session sleep leaves an older agent session `running` on the slept node, so a check
    // on the agent session's status alone would wake the container to stop or suspend it.
    it.each([
      ['stops', 'stop', 'stopped'],
      ['suspends', 'suspend', 'suspended'],
    ] as const)(
      'leaves the container asleep when the workspace page %s a session the sleep left running',
      async (_verb, action, status) => {
        const leftRunning = seedOlderRunningAgentSession();
        await sleepThroughSessionSleep();
        expect(runtimeRows().node).toEqual(SLEPT_ROWS.node);
        expect(agentSessionStatus(leftRunning)).toBe('running');
        // The person's Sleep asked the awake agent to cancel before teardown (required sleep);
        // only what the workspace page does afterwards is under test here.
        const signalsBeforeAction = vmAgent.signals.length;

        const response = await postWorkspaceAgentAction(action, leftRunning);

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ status });
        expect(vmAgent.starts).toBe(0);
        expect(vmAgent.signals.slice(signalsBeforeAction)).toEqual([]);
        // Liveness: the route still recorded the transition it was asked for.
        expect(agentSessionStatus(leftRunning)).toBe(status);
      }
    );

    it('still suspends a live agent from the workspace page', async () => {
      const response = await postWorkspaceAgentAction('suspend');

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: 'suspended' });
      expect(vmAgent.signals).toEqual([`${AGENT_PATH}/suspend`]);
    });

    it('still stops an orphaned agent that is not running from the workspace page', async () => {
      d1.prepare(`UPDATE agent_sessions SET status = 'error' WHERE id = ?`).run(AGENT_SESSION_ID);

      const response = await postWorkspaceAgentAction('stop');

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'error' });
      expect(vmAgent.signals).toEqual([`${AGENT_PATH}/stop`]);
    });
  });
});
