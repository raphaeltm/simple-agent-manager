/**
 * Links an agent attaches to an inbox item (an ask, review, result or task), checked as stored
 * references of the item's project. Shared by `inbox-agent-core.ts`, `inbox-agent-edits.ts`, `inbox-agent-replies.ts` and
 * `inbox-agent-tasks.ts`.
 */
import {
  INBOX_AGENT_LINK_KINDS,
  INBOX_AGENT_URL_LINK_KINDS,
  type InboxAgentLinkKind,
  type InboxLink,
} from '@simple-agent-manager/shared';
import * as v from 'valibot';

import { OperationError } from './errors';
import type { InboxLimits } from './inbox-settings';
import { sanitizeUserInput } from './sanitize-user-input';
import type { OperationContext } from './types';

export const AgentLinkInputSchema = v.object({
  kind: v.picklist(INBOX_AGENT_LINK_KINDS),
  id: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
  url: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(500))),
  label: v.optional(v.pipe(v.string(), v.maxLength(200))),
});
export type AgentLinkInput = v.InferInput<typeof AgentLinkInputSchema>;

const isUrlKind = (kind: InboxAgentLinkKind) => INBOX_AGENT_URL_LINK_KINDS.includes(kind);

/**
 * Links as stored references, each checked as this project's. A URL kind keeps its URL in `id`,
 * which is what the inbox's link chips read (`linkTarget`, `apps/web`).
 */
export async function checkedLinks(
  ctx: OperationContext,
  projectId: string,
  raw: AgentLinkInput[],
  limits: InboxLimits
): Promise<InboxLink[]> {
  if (raw.length > limits.linksMax)
    throw new OperationError('invalid_input', `at most ${limits.linksMax} links`);
  const links = raw.map((link, index): InboxLink => {
    const value = isUrlKind(link.kind) ? (link.url ?? link.id) : link.id;
    if (!value)
      throw new OperationError(
        'invalid_input',
        `links[${index}]: a ${link.kind} link needs ${isUrlKind(link.kind) ? 'url' : 'id'}`
      );
    if (isUrlKind(link.kind) && !/^https:\/\//i.test(value))
      throw new OperationError('invalid_input', `links[${index}]: url must start with https://`);
    const label = link.label === undefined ? '' : sanitizeUserInput(link.label).trim();
    return { kind: link.kind, id: value.trim(), label: label || null };
  });
  if (links.length === 0) return links;
  const problems = await ctx.ports.inbox.checkLinkTargets(projectId, links);
  const refused = problems
    .map((problem, index) =>
      problem ? `links[${index}] (${links[index]?.kind}): ${problem}` : null
    )
    .filter((problem): problem is string => problem !== null);
  if (refused.length > 0) throw new OperationError('invalid_input', refused.join('; '));
  return links;
}
