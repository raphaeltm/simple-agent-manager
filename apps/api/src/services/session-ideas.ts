import { listLinks } from '@simple-agent-manager/operations';

import type { Env } from '../env';
import { operationDeps } from '../operation-ports';

type IdeaDetails = { id: string; title: string | null; status: string | null };

export async function listSessionIdeas(
  env: Env,
  projectId: string,
  sessionId: string,
  loadDetails: (ids: string[]) => Promise<IdeaDetails[]>
) {
  const links = await listLinks(operationDeps(env), projectId, 'session', sessionId);
  // One idea can have several relations. Preserve the first relation and its context.
  const seen = new Set<string>();
  const ideas = links.filter((link) => {
    if (link.sourceKind !== 'session' || link.targetKind !== 'idea' || seen.has(link.targetId))
      return false;
    seen.add(link.targetId);
    return true;
  });
  if (!ideas.length) return [];

  const rows = await loadDetails([...seen]);
  const details = new Map(rows.map((row) => [row.id, row]));
  return ideas.map((link) => {
    const task = details.get(link.targetId);
    return {
      taskId: link.targetId,
      title: task?.title ?? null,
      status: task?.status ?? null,
      context: link.context,
      linkedAt: link.firstAt,
      relation: link.relation,
    };
  });
}
