/**
 * MCP instruction tools — get_instructions (request_human_input lives in ./human-input-tool
 * and is re-exported here for existing importers).
 */
import { KNOWLEDGE_DEFAULTS } from '@simple-agent-manager/shared';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../db/schema';
import type { KnowledgeEntityIndexEntry } from '../../durable-objects/project-data/knowledge';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { resolveAgentMessageChannelsConfig } from '../../services/agent-message-channels';
import { isArtifactsAvailable } from '../../services/artifacts/backend';
import { validInternalRemote } from '../../services/artifacts/internal-remote';
import { resolveOperationsPlaybook } from '../../services/fleet-ops/playbook';
import * as projectDataService from '../../services/project-data';
import {
  INTERNAL_ERROR,
  jsonRpcError,
  type JsonRpcResponse,
  jsonRpcSuccess,
  type McpTokenData,
} from './_helpers';
import type { BudgetedPolicy, InstructionPayloadParts } from './instruction-budget';
import { buildEventingInstructions } from './instruction-eventing-guidance';
import {
  buildKnowledgeInstructions,
  buildPolicyInstructions,
  serializeRejection,
} from './instruction-formatting';
import { buildInstructionIdeaSlice, type InstructionIdeaContext } from './instruction-idea-context';
import { INBOX_TURN_END_INSTRUCTION } from './instruction-inbox-guidance';
import { renderWithinBudgets } from './instruction-payload';
import { buildMacInstructions } from './mac-instructions';
import { buildSleepInstruction } from './sleep-instructions';

export { handleRequestHumanInput } from './human-input-tool';

type InstructionContextType = 'task' | 'conversation' | 'direct-workspace';

interface ResolvedInstructionContext {
  type: InstructionContextType;
  task?: schema.Task;
  session?: Record<string, unknown> | null;
  chatSessionId?: string | null;
  workspaceId?: string | null;
  agentSessionId?: string | null;
}

function inferInstructionContextType(tokenData: McpTokenData): InstructionContextType {
  if (tokenData.contextType) return tokenData.contextType;
  if (tokenData.taskId) return 'task';
  if (tokenData.chatSessionId) return 'conversation';
  return 'direct-workspace';
}

export async function resolveInstructionContext(
  tokenData: McpTokenData,
  env: Env
): Promise<{ ok: true; context: ResolvedInstructionContext } | { ok: false; message: string }> {
  const contextType = inferInstructionContextType(tokenData);

  if (contextType === 'task') {
    if (!tokenData.taskId) {
      return { ok: false, message: 'Task context missing taskId' };
    }
    const db = drizzle(env.DATABASE, { schema });
    const taskRows = await db
      .select()
      .from(schema.tasks)
      .where(
        and(eq(schema.tasks.id, tokenData.taskId), eq(schema.tasks.projectId, tokenData.projectId))
      )
      .limit(1);

    const task = taskRows[0];
    if (!task) {
      return { ok: false, message: 'Task not found' };
    }
    return { ok: true, context: { type: 'task', task } };
  }

  if (!tokenData.projectId || !tokenData.workspaceId) {
    return { ok: false, message: 'Instruction context missing projectId or workspaceId' };
  }

  if (contextType === 'conversation' && !tokenData.chatSessionId) {
    return { ok: false, message: 'Conversation context missing chatSessionId' };
  }

  const session = tokenData.chatSessionId
    ? await projectDataService
        .getSession(env, tokenData.projectId, tokenData.chatSessionId)
        .catch(() => null)
    : null;

  if (contextType === 'conversation' && !session) {
    return { ok: false, message: 'Conversation session not found' };
  }

  return {
    ok: true,
    context: {
      type: contextType,
      session,
      chatSessionId: tokenData.chatSessionId ?? null,
      workspaceId: tokenData.workspaceId,
      agentSessionId: tokenData.agentSessionId ?? null,
    },
  };
}

export async function handleGetInstructions(
  requestId: string | number | null,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const db = drizzle(env.DATABASE, { schema });

  const resolved = await resolveInstructionContext(tokenData, env);
  if (!resolved.ok) {
    return jsonRpcError(requestId, INTERNAL_ERROR, resolved.message);
  }
  const { context } = resolved;

  // Fetch project
  const projectRows = await db
    .select()
    .from(schema.projects)
    .where(eq(schema.projects.id, tokenData.projectId))
    .limit(1);

  const project = projectRows[0];
  if (!project) {
    return jsonRpcError(requestId, INTERNAL_ERROR, 'Project not found');
  }

  const internalGit =
    isArtifactsAvailable(env) &&
    project.artifactsRepoId &&
    project.internalGitUrl &&
    validInternalRemote(project.internalGitUrl, project.artifactsRepoId)
      ? {
          url: project.internalGitUrl,
          remotes: ['sam', 'sam-internal'],
          branch: 'experiments/' + (tokenData.taskId || tokenData.workspaceId),
        }
      : undefined;

  // Auto-retrieve high-confidence knowledge for this project.
  // Keyword-matching against the task title misses most relevant knowledge, so instead
  // of guessing from the title we take everything above a confidence bar and rank it by
  // relevance (confidence x recency of last confirmation), capped per entity. The cap
  // matters: injection used to be ordered alphabetically by entity name, so in practice
  // one grab-bag entity consumed 46 of 50 slots and entities the agent is explicitly
  // told to consult never appeared. Whatever does not fit is still discoverable via the
  // entity index appended below.
  const minConfidence =
    parseFloat(env.KNOWLEDGE_AUTO_RETRIEVE_MIN_CONFIDENCE || '') ||
    KNOWLEDGE_DEFAULTS.autoRetrieveMinConfidence;
  const highConfidenceLimit =
    parseInt(env.KNOWLEDGE_AUTO_RETRIEVE_HIGH_CONFIDENCE_LIMIT || '', 10) ||
    KNOWLEDGE_DEFAULTS.autoRetrieveHighConfidenceLimit;
  const perEntityLimit =
    parseInt(env.KNOWLEDGE_AUTO_RETRIEVE_PER_ENTITY_LIMIT || '', 10) ||
    KNOWLEDGE_DEFAULTS.autoRetrievePerEntityLimit;
  const entityIndexLimit =
    parseInt(env.KNOWLEDGE_ENTITY_INDEX_LIMIT || '', 10) || KNOWLEDGE_DEFAULTS.entityIndexLimit;
  // The chat this agent is attached to. Task contexts carry it on the task row; a
  // conversation context carries it on the token.
  const chatSessionId =
    context.chatSessionId ?? context.task?.chatSessionId ?? tokenData.chatSessionId ?? null;
  let knowledgeContext: {
    entityName: string;
    entityType: string;
    observation: string;
    confidence: number;
  }[] = [];
  // Retrieve active project policies (Phase 4: Policy Propagation).
  // Policies are dynamic rules and preferences that agents must follow.
  let policyContext: BudgetedPolicy[] = [];
  let entityIndex: KnowledgeEntityIndexEntry[] = [];
  let totalEntities = 0;

  // These three reads all target the same ProjectData DO and none depends on another's
  // result, so they run concurrently rather than as three serial round-trips on a path
  // that executes at every session start (rule 60).
  //
  // Each is isolated: a failure degrades only its own slice. That matters most for the
  // entity index, which is what tells the agent the injected set is partial — if ranked
  // retrieval dies, the index alone still says what exists and how to fetch it, instead
  // of the pre-existing behaviour of silently injecting nothing at all.
  const [
    knowledgeResult,
    entityIndexResult,
    policyResult,
    ideaSliceResult,
    playbookResult,
    macResult,
    sleepResult,
  ] = await Promise.allSettled([
    projectDataService.getAllHighConfidenceKnowledge(
      env,
      tokenData.projectId,
      minConfidence,
      highConfidenceLimit,
      perEntityLimit
    ),
    projectDataService.getKnowledgeEntityIndex(env, tokenData.projectId, entityIndexLimit),
    projectDataService.getActivePolicies(env, tokenData.projectId),
    // Already isolated internally; a failure degrades to "no idea block".
    buildInstructionIdeaSlice(env, tokenData.projectId, chatSessionId),
    // Already isolated internally; null outside the Operations project or with tools off.
    resolveOperationsPlaybook(env, tokenData.projectId),
    // Only a hint: without it the agent works as before.
    buildMacInstructions(env, tokenData.projectId, tokenData.workspaceId),
    // The save size and retention it quotes are admin settings. When they cannot be read it
    // quotes the default size and no number of days.
    tokenData.workspaceId ? buildSleepInstruction(env) : null,
  ]);
  const operationsPlaybook = playbookResult.status === 'fulfilled' ? playbookResult.value : null;

  // Each slice is shape-checked, not just status-checked. `allSettled` only reports
  // whether the RPC threw; a fulfilled-but-malformed value (an older DO revision mid-deploy,
  // a shape change) would otherwise throw HERE, outside any try/catch, and 500 the entire
  // get_instructions call — taking session bootstrap down with it. A degraded knowledge
  // slice must cost only that slice.
  if (knowledgeResult.status === 'fulfilled' && Array.isArray(knowledgeResult.value)) {
    knowledgeContext = knowledgeResult.value.map((r) => ({
      entityName: r.entityName,
      entityType: r.entityType,
      observation: r.content,
      confidence: r.confidence,
    }));
  } else {
    log.warn('mcp.get_instructions.knowledge_retrieval_failed', {
      projectId: tokenData.projectId,
      error:
        knowledgeResult.status === 'rejected'
          ? serializeRejection(knowledgeResult.reason)
          : 'malformed_result',
    });
  }

  if (entityIndexResult.status === 'fulfilled' && Array.isArray(entityIndexResult.value?.entries)) {
    entityIndex = entityIndexResult.value.entries;
    totalEntities =
      typeof entityIndexResult.value.totalEntities === 'number'
        ? entityIndexResult.value.totalEntities
        : entityIndex.length;
  } else {
    log.warn('mcp.get_instructions.knowledge_entity_index_failed', {
      projectId: tokenData.projectId,
      error:
        entityIndexResult.status === 'rejected'
          ? serializeRejection(entityIndexResult.reason)
          : 'malformed_result',
    });
  }

  let ideaSlice: { idea: InstructionIdeaContext; instructions: string[] } | null = null;
  if (ideaSliceResult.status === 'fulfilled') {
    ideaSlice = ideaSliceResult.value ?? null;
  } else {
    log.warn('mcp.get_instructions.idea_context_failed', {
      projectId: tokenData.projectId,
      chatSessionId,
      error: serializeRejection(ideaSliceResult.reason),
    });
  }

  if (macResult.status === 'rejected') {
    log.warn('mcp.get_instructions.mac_hint_failed', {
      projectId: tokenData.projectId,
      workspaceId: tokenData.workspaceId,
      error: serializeRejection(macResult.reason),
    });
  }

  if (policyResult.status === 'fulfilled' && Array.isArray(policyResult.value)) {
    policyContext = policyResult.value.map((p) => ({
      id: p.id,
      category: p.category,
      title: p.title,
      content: p.content,
      confidence: p.confidence,
      scope: p.scope,
      expiresAt: p.expiresAt,
      // An older DO revision mid-deploy returns rows without these; read them as pinned.
      injectMode: p.injectMode ?? 'pinned',
      updatedAt: p.updatedAt,
    }));
  } else {
    log.warn('mcp.get_instructions.policy_retrieval_failed', {
      projectId: tokenData.projectId,
      error:
        policyResult.status === 'rejected'
          ? serializeRejection(policyResult.reason)
          : 'malformed_result',
    });
  }

  // Build knowledge-related instructions based on whether knowledge exists.
  // A project with entities but nothing above the confidence bar still has knowledge —
  // it is reachable by search — so it must not get the "no stored knowledge" bootstrap text.
  const knowledgeInstructions = buildKnowledgeInstructions(
    knowledgeContext.length > 0 || entityIndex.length > 0,
    context.type === 'conversation' || context.task?.taskMode === 'conversation'
  );

  const policyInstructions = buildPolicyInstructions(
    policyContext.length > 0,
    context.type === 'conversation' || context.task?.taskMode === 'conversation'
  );

  const isConversation =
    context.type === 'conversation' || context.task?.taskMode === 'conversation';

  const buildResult = (parts: InstructionPayloadParts) => ({
    context: {
      type: context.type,
      chatSessionId: context.chatSessionId ?? undefined,
      workspaceId: context.workspaceId ?? tokenData.workspaceId,
      agentSessionId: context.agentSessionId ?? tokenData.agentSessionId,
    },
    ...(context.task
      ? {
          task: {
            id: context.task.id,
            title: context.task.title,
            description: context.task.description,
            status: context.task.status,
            priority: context.task.priority,
            outputBranch: context.task.outputBranch,
            ...(context.task.coordinationChannel
              ? { coordinationChannel: context.task.coordinationChannel }
              : {}),
          },
        }
      : {}),
    ...(context.session
      ? {
          session: {
            id: context.chatSessionId,
            topic: typeof context.session.topic === 'string' ? context.session.topic : null,
          },
        }
      : {}),
    // Present only when this chat was started from an idea (Start work). The content is
    // wrapped in the untrusted-data envelope; see operations/untrusted-text.ts.
    ...(ideaSlice ? { idea: ideaSlice.idea } : {}),
    project: {
      id: project.id,
      name: project.name,
      repository: project.repository,
      defaultBranch: project.defaultBranch,
      repoProvider: project.repoProvider || 'github',
      ...(internalGit ? { internalGit } : {}),
    },
    instructions: [
      'Tool names in these instructions refer to SAM MCP tools from the `sam-mcp` MCP server.',
      // How to reach a person; the inbox tools need a task-backed agent token. Second, so it is
      // read before the mode details: an agent that saw it eighth still answered in the chat.
      ...(tokenData.taskId ? [INBOX_TURN_END_INSTRUCTION] : []),
      'After reading this response, check whether the current chat session topic/title accurately reflects the actual work. ' +
        'If the title is stale, generic, copied from a fork such as "get details from previous session", or the session changes direction later, ' +
        'call the SAM MCP `update_session_topic` tool with a concise descriptive topic.',
      ...(isConversation
        ? [
            // The chat is where the person writes to you, not where they read: answers go to
            // their inbox (INBOX_TURN_END_INSTRUCTION, above). The inbox tools need a task, so a
            // taskless conversation keeps answering in the chat.
            tokenData.taskId
              ? 'A person started this conversation and may write to you here, but they do not watch it: whatever you want them to see goes in their inbox, as described above.'
              : 'You are in a conversation with a human. Respond to their messages directly.',
            'Use the SAM MCP `dispatch_task` tool to spawn follow-up work to other agents when needed.',
            'Use the SAM MCP `update_task_status` tool to report significant findings or progress.',
            'Do NOT call the SAM MCP `complete_task` tool — the human will end the conversation when they are ready.',
            'If you encounter blockers, report them via the SAM MCP `update_task_status` tool with a clear description.',
          ]
        : [
            'Call the SAM MCP `update_task_status` tool to report progress as you complete significant milestones.',
            'Call the SAM MCP `complete_task` tool with a summary when all work is done; when a pull request exists, pass its URL as `evidence.prUrl`.',
            'For external delivery, push your changes to the output branch before calling the SAM MCP `complete_task` tool.',
            'If you encounter blockers, report them via the SAM MCP `update_task_status` tool with a clear description.',
          ]),
      ...(sleepResult.status === 'fulfilled' && sleepResult.value ? [sleepResult.value] : []),
      ...(macResult.status === 'fulfilled' ? macResult.value : []),
      // Event tools need a task-backed agent token.
      ...(tokenData.taskId
        ? buildEventingInstructions({
            coordinationChannel: context.task?.coordinationChannel ?? null,
            agentMessageChannelsEnabled: resolveAgentMessageChannelsConfig(env).enabled,
          })
        : []),
      ...(ideaSlice ? ideaSlice.instructions : []),
      ...(operationsPlaybook
        ? ['This is the Operations project: follow `operationsPlaybook` when debugging SAM itself.']
        : []),
      ...knowledgeInstructions,
      ...policyInstructions,
      ...parts.sizeNotes,
      ...(internalGit
        ? [
            'Optional project Git storage for experiments on this codebase is in project.internalGit. Use ordinary Git. Check git remote get-url --all and --push --all for sam or sam-internal. Use only a remote whose sole fetch and push URLs both equal project.internalGit.url. If missing, report unavailable. Never substitute origin.',
            'For scratch work use a local branch without upstream. The first push shares its history with the project. Save with git push <remote> HEAD:refs/heads/<branch>, verify the tip with git ls-remote, and share the branch and commit. Resume with git fetch --no-tags <remote> refs/heads/<branch>, compare FETCH_HEAD with the saved commit before switching. Do not publish scratch work externally.',
          ]
        : []),
      ...((project.repoProvider || 'github') === 'github' && tokenData.workspaceId
        ? [
            'Run every `gh` command and GitHub API call through the SAM MCP `exec_with_secrets` tool with `github: { access: "read" }`, or `github: { access: "write" }` plus an `idempotencyKey` when it changes something. ' +
              'The shell has no GitHub token, so `gh` fails there; SAM gives each of these commands a current one. Example: `{ "argv": ["gh", "pr", "view", "12"], "secretNames": [], "github": { "access": "read" }, "waitMs": 7000 }`. If the answer says `running`, poll `exec_with_secrets_status`. ' +
              'Plain `git fetch` and `git push` work in the shell as usual; never run `gh auth login` or `gh auth setup-git`, which would replace the sign-in Git uses.',
          ]
        : []),
      ...(project.repoProvider === 'artifacts'
        ? [
            'This project uses SAM Git (Cloudflare Artifacts) — NOT GitHub.',
            'Do NOT use `gh pr create`, `gh` CLI, or any GitHub-specific commands.',
            'Push your changes directly to the remote branch. Summarize your changes in the task completion message.',
          ]
        : []),
      ...(project.repoProvider === 'gitlab'
        ? [
            'This project uses GitLab — NOT GitHub.',
            'Do NOT use `gh pr create`, `gh` CLI, or any GitHub-specific commands.',
            'For external delivery, push your changes to the remote branch. SAM will create a GitLab merge request from the workspace completion path when applicable.',
          ]
        : []),
    ],
    // Formatted directives are the SINGLE representation of knowledge and policies.
    //
    // These used to be accompanied by `knowledgeContext` / `policyContext` structured
    // arrays "for programmatic use", but nothing ever consumed them and every observation
    // and policy body was therefore serialized twice — ~86K chars (~21k tokens) of pure
    // duplication on every session bootstrap. Policy IDs (needed by `update_policy` /
    // `remove_policy`) lived only in the structured array, so they are now rendered inline
    // by formatPolicyDirectives instead. See the R1 token-optimization task.
    //
    // The policy id is deliberately conveyed in prose while every other id here
    // (`context.task.id`, `project.id`, `context.workspaceId`) is a structured field. Do
    // NOT "fix" that by re-adding a `policyIds` array: the only consumer of this payload is
    // the LLM, for which prose and JSON are equally parseable; a bare id array would need
    // its titles re-duplicated to be correlatable, costing ~2x the inline form; and callers
    // that need structured policy data already have `list_policies` / `get_policy`.
    ...(operationsPlaybook ? { operationsPlaybook } : {}),
    ...(parts.knowledgeDirectives ? { knowledgeDirectives: parts.knowledgeDirectives } : {}),
    ...(parts.policyDirectives ? { policyDirectives: parts.policyDirectives } : {}),
  });
  const render = (parts: InstructionPayloadParts) => JSON.stringify(buildResult(parts), null, 2);

  const text = await renderWithinBudgets({
    env,
    projectId: tokenData.projectId,
    contextType: context.type,
    policies: policyContext,
    knowledge: knowledgeContext,
    entityIndex,
    totalEntities,
    taskText: [
      context.task?.title,
      context.task?.description,
      typeof context.session?.topic === 'string' ? context.session.topic : null,
      ideaSlice?.idea.title,
    ]
      .filter((part): part is string => typeof part === 'string')
      .join('\n'),
    render,
  });

  return jsonRpcSuccess(requestId, { content: [{ type: 'text', text }] });
}
