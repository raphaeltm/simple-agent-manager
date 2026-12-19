import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import { agent, liveResumeContainer, seed } from './helpers/deliberate-agent-resume';

describe('Instant exact agent resume preserves its canonical worktree', () => {
  it.each([null, '/workspaces/project/.worktrees/review-branch'])(
    'passes worktree %s through live container resume without allocating compute',
    async (worktreePath) => {
      const f = await seed();
      await env.DATABASE.prepare('UPDATE agent_sessions SET worktree_path=? WHERE id=?')
        .bind(worktreePath, f.target.agentSessionId)
        .run();
      const requests: Request[] = [];
      const container = liveResumeContainer(f.target, async (_url, request) => {
        requests.push(request);
        if (request.method === 'GET') {
          return Response.json({
            sessions: [
              { id: f.target.agentSessionId, workspaceId: f.target.workspaceId, status: 'stopped' },
            ],
          });
        }
        expect(await request.json()).toEqual({
          restoreAgent: true,
          resumeAttemptId: expect.any(String),
          ...(worktreePath ? { worktreePath } : {}),
        });
        return Response.json({
          id: f.target.agentSessionId,
          workspaceId: f.target.workspaceId,
          status: 'running',
        });
      });
      expect(await container.resume()).toMatchObject({ ok: true, status: 'running' });
      expect(requests.map((request) => request.method)).toEqual(['GET', 'POST']);
      expect(container.fake.ensureAwake).not.toHaveBeenCalled();
      expect(container.fake.beginUnexpectedRecovery).not.toHaveBeenCalled();
      expect(await agent(f.target)).toMatchObject({
        status: 'running',
        worktree_path: worktreePath,
      });
    }
  );
});
