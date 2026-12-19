import type { MastraModelConfig } from '@mastra/core/llm';
import { buildCostEstimateWrite } from '@simple-agent-manager/ai-proxy';
import {
  filterModelsForAgentLoop,
  type PlatformAIModel,
  type SamConfig,
} from '@simple-agent-manager/shared';
import { drizzle } from 'drizzle-orm/d1';

import type { Env } from '../../../env';
import { log } from '../../../lib/logger';
import { resolveUpstreamAuth } from '../../../services/ai-billing';
import { incrementProviderUsage, incrementTokenUsage } from '../../../services/ai-token-budget';
import {
  type ChatCompletionsTarget,
  chatTargetHeaders,
  fetchChatTarget,
  LlmUnavailableError,
  resolveCloudflareWorkersAiTarget,
  resolveOpenAICompatibleTarget,
} from '../../../services/llm-chat-target';
import {
  aiGatewayOnlyHeaders,
  hasLocalAiCostMetering,
} from '../../../services/platform-capabilities';
import { buildAnthropicGatewayUrl } from '../agent-loop-helpers';

/** Provider ID of the OpenAI-compatible Workers AI route; also its providerOptions key. */
const WORKERS_AI_PROVIDER_ID = 'sam-workers-ai';
/** Provider ID of an admin-configured OpenAI-compatible endpoint (no provider options). */
const OPENAI_COMPATIBLE_PROVIDER_ID = 'sam-openai-compatible';

/**
 * The language model for one private turn, routed through the SAM AI Gateway.
 * `sessionAffinity` keeps a conversation on one Workers AI instance so the repeated
 * instructions/tools/history prefix hits the prefix cache (billed at the cached rate).
 */
export async function resolveOperatorModel(
  env: Env,
  modelId: string,
  headers: { metadata: string; sessionAffinity: string }
): Promise<MastraModelConfig> {
  const { ModelRouterLanguageModel, ModelsDevGateway } = await import('@mastra/core/llm');
  // An admin-configured OpenAI-compatible endpoint replaces the model route for the agent.
  const endpoint = await resolveOpenAICompatibleTarget(env, 'agent', modelId);
  if (endpoint) return openAICompatibleEndpointModel(endpoint, headers);
  if (modelId.startsWith('claude-')) {
    const auth = await resolveUpstreamAuth(env, drizzle(env.DATABASE));
    const gateway = new ModelsDevGateway({
      anthropic: {
        name: 'SAM Anthropic gateway',
        gateway: 'models.dev',
        models: [modelId],
        apiKeyEnvVar: '',
        url: buildAnthropicGatewayUrl(env).replace(/\/messages$/, ''),
      },
    });
    return gateway.resolveLanguageModel({
      providerId: 'anthropic',
      modelId,
      apiKey: auth.headers['x-api-key'] ?? '',
      headers: {
        ...auth.headers,
        ...aiGatewayOnlyHeaders(env, { 'cf-aig-metadata': headers.metadata }),
      },
    });
  }
  if (modelId.startsWith('@cf/') || modelId.startsWith('@hf/')) {
    const target = resolveCloudflareWorkersAiTarget(env, modelId);
    if (!target) throw new LlmUnavailableError('agent');
    return new ModelRouterLanguageModel({
      providerId: WORKERS_AI_PROVIDER_ID,
      modelId,
      url: target.baseUrl,
      apiKey: env.CF_API_TOKEN,
      headers: chatHeadersWithoutAuth(target, headers),
      api: 'chat',
    });
  }
  throw new Error('Unsupported SAM model provider');
}

/**
 * The chat model for an admin-configured endpoint. This is what `ModelRouterLanguageModel` builds
 * for a `url` config (the same @ai-sdk/openai-compatible version, `chatModel`, structured
 * outputs on), built directly because the router has no `fetch` option: every request, including
 * each redirect hop, must go through the endpoint's guarded fetch (`fetchChatTarget`).
 */
async function openAICompatibleEndpointModel(
  endpoint: ChatCompletionsTarget,
  headers: { metadata: string; sessionAffinity: string }
): Promise<MastraModelConfig> {
  const { createOpenAICompatible } = await import('@ai-sdk/openai-compatible');
  return createOpenAICompatible({
    name: OPENAI_COMPATIBLE_PROVIDER_ID,
    baseURL: endpoint.baseUrl,
    apiKey: endpoint.apiKey ?? undefined,
    headers: chatHeadersWithoutAuth(endpoint, headers),
    supportsStructuredOutputs: true,
    fetch: (input, init) =>
      fetchChatTarget(endpoint, init ?? {}, input instanceof Request ? input.url : String(input)),
  }).chatModel(endpoint.model);
}

/** The router sets Authorization from apiKey; gateway attribution goes to Cloudflare only. */
function chatHeadersWithoutAuth(
  target: ChatCompletionsTarget,
  headers: { metadata: string; sessionAffinity: string }
): Record<string, string> {
  const all = chatTargetHeaders(target, {
    'cf-aig-metadata': headers.metadata,
    'x-session-affinity': headers.sessionAffinity,
  });
  return Object.fromEntries(
    Object.entries(all).filter(([name]) => name !== 'Authorization' && name !== 'Content-Type')
  );
}

/**
 * Hierarchy scopes guide harness selection; the account assistant uses the explicit installation
 * SAM_MODEL with the shared agent-loop reliability floor and Chat Completions tools. A custom
 * endpoint supplies its own model/capabilities independently of this catalog billing entry.
 */
export function assertOperatorModelSupportsTools(
  model: PlatformAIModel,
  customEndpoint: boolean
): void {
  if (
    !customEndpoint &&
    (filterModelsForAgentLoop([model]).length === 0 ||
      model.supportsChatCompletionsToolCalls === false)
  )
    throw new Error('SAM model must support reliable Chat Completions tool calls');
}

/** Model quirks live in one explicit boundary (compare `getTaskTitleModelControls`). */
export function operatorProviderOptions(modelId: string) {
  switch (modelId) {
    case '@cf/deepseek-ai/deepseek-v4.1-flash-1017':
      // Low effort keeps tool turns responsive (DeepSeek otherwise defaults to high).
      return { [WORKERS_AI_PROVIDER_ID]: { reasoningEffort: 'low' } };
    default:
      return undefined;
  }
}

interface StepUsageInput {
  usage: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number };
  request: { body?: unknown };
  text: string;
  reasoningText: string | undefined;
  toolCalls: unknown[];
}

/** Bytes/3 over-counts typical English token density, so an estimate errs toward the budget. */
function estimateTokens(value: unknown): number {
  const text = typeof value === 'string' ? value : (JSON.stringify(value ?? '') ?? '');
  return Math.ceil(new TextEncoder().encode(text).byteLength / 3);
}

/**
 * Charge one model step to the user's AI budget. A provider that omits usage (a streamed
 * response without a usage chunk) must not make the step free, so missing counts are
 * estimated from the step's own request and output and the gap is logged.
 */
export async function recordOperatorStepUsage(
  env: Env,
  userId: string,
  config: SamConfig,
  catalogModel: PlatformAIModel,
  step: StepUsageInput,
  customEndpoint = false
): Promise<void> {
  const reportedInput = step.usage.inputTokens;
  const reportedOutput = step.usage.outputTokens;
  const input = reportedInput ?? estimateTokens(step.request.body);
  const output =
    reportedOutput ??
    estimateTokens(`${step.text}${step.reasoningText ?? ''}${JSON.stringify(step.toolCalls)}`);
  if (reportedInput === undefined || reportedOutput === undefined)
    log.warn('sam.operator.usage_estimated', {
      userId,
      model: config.model,
      inputReported: reportedInput !== undefined,
      outputReported: reportedOutput !== undefined,
      input,
      output,
    });
  const cached = Math.min(input, Math.max(0, step.usage.cachedInputTokens ?? 0));
  const cachedRate = catalogModel.costPer1kCachedInputTokens ?? catalogModel.costPer1kInputTokens;
  const anthropic = config.model.startsWith('claude-');
  const providerId = anthropic ? 'anthropic' : 'workers-ai';
  const providerName = anthropic ? 'Anthropic' : 'Cloudflare Workers AI';
  const costUsd = customEndpoint
    ? 0
    : ((input - cached) * catalogModel.costPer1kInputTokens +
        cached * cachedRate +
        output * catalogModel.costPer1kOutputTokens) /
      1000;
  const localMetering = hasLocalAiCostMetering(env);
  // With AI Gateway the gateway's logs are the spend record: the price only backstops the
  // gateway's hourly total (ai-cost-estimate.ts) and stays out of the display rows, which
  // GET /api/usage/ai adds to gateway totals.
  const costEstimate = localMetering ? undefined : buildCostEstimateWrite(costUsd);
  await incrementTokenUsage(
    env.KV,
    userId,
    input,
    output,
    env,
    ...(costEstimate ? [costEstimate] : [])
  );
  await incrementProviderUsage(
    env.KV,
    userId,
    {
      gatewayRouted: !customEndpoint && !localMetering,
      providerId: customEndpoint ? 'openai-compatible' : providerId,
      providerName: customEndpoint ? 'OpenAI-compatible endpoint' : providerName,
      dialect: !customEndpoint && anthropic ? 'anthropic' : 'openai',
    },
    input,
    output,
    env,
    localMetering ? costUsd : 0,
    // Per-model breakdown only where SAM's own record is the spend record (ai-model-usage.ts).
    !customEndpoint && localMetering ? catalogModel.id : undefined
  );
}
