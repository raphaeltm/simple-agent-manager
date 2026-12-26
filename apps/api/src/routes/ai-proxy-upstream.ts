export const customEndpointResponses = new WeakSet<Response>();
/**
 * AI proxy upstream forwarding — sends prepared requests to Workers AI,
 * Anthropic, or OpenAI through Cloudflare AI Gateway, translating Anthropic's
 * Messages API format to/from the OpenAI chat completions format.
 *
 * Split out of ai-proxy.ts per .claude/rules/18-file-size-limits.md — pure
 * extraction, no behavior change.
 */
import { AI_PROVIDER_BASE_URLS } from '@simple-agent-manager/shared';
import * as v from 'valibot';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { readResponseJson } from '../lib/runtime-validation';
import {
  createAnthropicToOpenAIStream,
  translateRequestToAnthropic,
  translateResponseToOpenAI,
} from '../services/ai-anthropic-translate';
import type { UpstreamAuth } from '../services/ai-billing';
import { resolveUnifiedBillingToken } from '../services/ai-billing';
import { buildAnthropicGatewayUrl } from '../services/ai-proxy-shared';
import { type AiUpstreamFetch, globalUpstreamFetch } from '../services/ai-test-upstream';
import { copyCredentialLimitHeaders } from '../services/credential-limit-events';
import {
  chatTargetHeaders,
  fetchChatTarget,
  LlmUnavailableError,
  resolveWorkersAiChatTarget,
} from '../services/llm-chat-target';
import { aiGatewayOnlyHeaders, resolveAiGatewayId } from '../services/platform-capabilities';
import { credentialErrorHeaders, openaiError } from './ai-proxy-passthrough-errors';

const anthropicContentBlockSchema = v.variant('type', [
  v.object({ type: v.literal('text'), text: v.string() }),
  v.object({ type: v.literal('tool_use'), id: v.string(), name: v.string(), input: v.unknown() }),
]);

const anthropicResponseSchema = v.object({
  id: v.string(),
  type: v.literal('message'),
  role: v.literal('assistant'),
  content: v.array(anthropicContentBlockSchema),
  model: v.string(),
  stop_reason: v.nullable(v.string()),
  usage: v.object({
    input_tokens: v.number(),
    output_tokens: v.number(),
  }),
});

async function inferenceError(response: Response, event: string, omitBody = false) {
  const errorText = await response.text();
  log.error(event, {
    status: response.status,
    body: omitBody ? '[external endpoint body omitted]' : errorText.slice(0, 500),
  });
  return openaiError(
    `AI inference failed (${response.status}). Please try again.`,
    'server_error',
    response.status,
    credentialErrorHeaders(response.headers)
  );
}

function passThrough(response: Response, stream: unknown, provider: 'openai' | 'workers-ai') {
  const headers = new Headers();
  const contentType = response.headers.get('content-type');
  if (contentType) headers.set('Content-Type', contentType);
  if (provider === 'openai') copyCredentialLimitHeaders(response.headers, headers);
  if (stream) {
    headers.set('Cache-Control', 'no-cache');
    headers.set('Connection', 'keep-alive');
    headers.set('X-Accel-Buffering', 'no');
  }
  return new Response(response.body, { status: response.status, headers });
}

/** Forward request to Workers AI (transparent OpenAI-format pass-through). */
export async function forwardToWorkersAI(
  env: Env,
  body: Record<string, unknown>,
  modelId: string,
  aigMetadata: string
): Promise<Response> {
  let target;
  try {
    target = await resolveWorkersAiChatTarget(env, 'aiProxy', modelId);
  } catch (err) {
    if (!(err instanceof LlmUnavailableError)) throw err;
    return new Response(
      JSON.stringify({
        error: { message: err.message, type: 'api_error', code: 'LLM_SETTINGS_UNAVAILABLE' },
      }),
      { status: 503, headers: { 'Content-Type': 'application/json' } }
    );
  }
  if (!target)
    return new Response(
      JSON.stringify({
        error: { message: 'Model route is unavailable', code: 'FEATURE_UNAVAILABLE' },
      }),
      { status: 404, headers: { 'Content-Type': 'application/json' } }
    );
  const gatewayBody = { ...body, model: target.model };

  const response = await fetchChatTarget(target, {
    method: 'POST',
    headers: chatTargetHeaders(target, { 'cf-aig-metadata': aigMetadata }),
    body: JSON.stringify(gatewayBody),
  });

  if (!response.ok) {
    return inferenceError(
      response,
      'ai_proxy.workers_ai_error',
      target.kind === 'openai-compatible'
    );
  }

  const forwarded = passThrough(response, body.stream, 'workers-ai');
  if (target.kind === 'openai-compatible') customEndpointResponses.add(forwarded);
  return forwarded;
}

/** Forward request to Anthropic via AI Gateway (with format translation). */
export async function forwardToAnthropic(
  env: Env,
  body: Record<string, unknown>,
  modelId: string,
  aigMetadata: string,
  upstreamAuth: UpstreamAuth,
  upstreamFetch: AiUpstreamFetch = globalUpstreamFetch
): Promise<Response> {
  // Translate OpenAI format → Anthropic Messages format
  const anthropicRequest = translateRequestToAnthropic(body, modelId);
  const gatewayUrl = buildAnthropicGatewayUrl(env);

  const response = await upstreamFetch(gatewayUrl, {
    method: 'POST',
    headers: {
      ...upstreamAuth.headers,
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json',
      ...aiGatewayOnlyHeaders(env, { 'cf-aig-metadata': aigMetadata }),
    },
    body: JSON.stringify(anthropicRequest),
  });

  if (!response.ok) return inferenceError(response, 'ai_proxy.anthropic_error');

  // Non-streaming: translate response
  if (!body.stream) {
    const anthropicResponse = await readResponseJson(
      response,
      anthropicResponseSchema,
      'ai-proxy.anthropic_response'
    );
    const openAIResponse = translateResponseToOpenAI(anthropicResponse);
    const responseHeaders = new Headers({ 'Content-Type': 'application/json' });
    copyCredentialLimitHeaders(response.headers, responseHeaders);
    return new Response(JSON.stringify(openAIResponse), {
      status: 200,
      headers: responseHeaders,
    });
  }

  // Streaming: pipe through format translation transform
  if (!response.body) {
    return new Response(
      JSON.stringify({
        error: { message: 'No response body from Anthropic', type: 'server_error' },
      }),
      { status: 502, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const transformStream = createAnthropicToOpenAIStream(modelId);
  const translatedBody = response.body.pipeThrough(transformStream);

  const responseHeaders = new Headers({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  copyCredentialLimitHeaders(response.headers, responseHeaders);
  return new Response(translatedBody, { status: 200, headers: responseHeaders });
}

/** Forward request to OpenAI via AI Gateway (OpenAI-native format, no translation needed). */
export async function forwardToOpenAI(
  endpoint: 'chat/completions' | 'responses',
  env: Env,
  body: Record<string, unknown>,
  modelId: string,
  aigMetadata: string,
  openaiApiKey: string,
  upstreamFetch: AiUpstreamFetch = globalUpstreamFetch
): Promise<Response> {
  const gatewayId = resolveAiGatewayId(env);
  const baseUrl = gatewayId
    ? `https://gateway.ai.cloudflare.com/v1/${env.CF_ACCOUNT_ID}/${gatewayId}/openai/v1`
    : AI_PROVIDER_BASE_URLS.openai;
  const gatewayUrl = `${baseUrl}/${endpoint}`;
  const gatewayBody = { ...body, model: modelId };

  // Use cf-aig-authorization for Unified Billing when available, otherwise standard Bearer
  const cfToken = resolveUnifiedBillingToken(env);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...aiGatewayOnlyHeaders(env, { 'cf-aig-metadata': aigMetadata }),
  };
  if (cfToken) {
    headers['cf-aig-authorization'] = `Bearer ${cfToken}`;
  } else {
    headers['Authorization'] = `Bearer ${openaiApiKey}`;
  }

  const response = await upstreamFetch(gatewayUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(gatewayBody),
  });

  if (!response.ok) {
    return inferenceError(
      response,
      endpoint === 'responses' ? 'ai_proxy.openai_responses_error' : 'ai_proxy.openai_error'
    );
  }
  return passThrough(response, body.stream, 'openai');
}
