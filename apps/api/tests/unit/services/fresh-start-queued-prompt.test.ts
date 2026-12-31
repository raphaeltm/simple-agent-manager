/**
 * Idea 01MB1T41694KACJRHEJ6ZA4E5B: a wake's fresh agent start carries the person's queued message.
 * The VM wake is covered end to end in `tests/workers/eviction-restored-session-prompt.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const projectData = vi.hoisted(() => ({ getFreshStartQueuedPrompt: vi.fn() }));
vi.mock('../../../src/services/project-data', () => projectData);

import type { Env } from '../../../src/env';
import { instantStartWithQueuedPrompt } from '../../../src/services/instant-transcript-fallback';
import {
  SESSION_RECOVERY_INITIAL_PROMPT,
  sessionRecoveryInitialPrompt,
  sessionRecoveryInstructionsForQueuedMessage,
} from '../../../src/services/session-sleep-fallback-messages';

const env = {} as Env;
const input = {
  workspaceId: 'workspace-1',
  nodeId: 'node-1',
  projectId: 'project-1',
  userId: 'user-1',
  chatSessionId: 'chat-1',
  agentSessionId: 'agent-1',
  startedAt: 42,
  contract: null,
  mcpServers: [],
};
const fresh = {
  protocolVersion: 1,
  deliveryId: 'sleep-fallback-agent-1-42',
  initialPrompt: SESSION_RECOVERY_INITIAL_PROMPT,
  injectedInstructions: 'SAM bootstrap instructions',
};
const queued = {
  id: 'follow-up-1',
  promptMessageId: 'message-1',
  content: 'Did CI pass? Fix it if not.',
};

describe('the recovery text for a start whose prompt is the queued message', () => {
  const slept = {
    version: 1,
    outcome: 'slept',
    trigger: 'attempt_budget',
    blockedReason: null,
    decidedAt: '2026-12-29T00:00:00Z',
    episodeStartedAt: '2026-12-28T23:45:00Z',
    failedAttempts: 3,
    lastError: null,
    recoveryPoint: null,
  } as const;
  const withPoint = {
    ...slept,
    recoveryPoint: {
      commit: '0123456789abcdef',
      branch: 'main',
      capturedAt: '2026-12-28T23:40:00Z',
      snapshotStatus: 'available',
      degradation: 'none',
      homeSaved: true,
    },
  } as never;
  it.each([
    ['the plain wake prompt', SESSION_RECOVERY_INITIAL_PROMPT],
    ['a fallback with no recovery point', sessionRecoveryInitialPrompt(slept as never)],
    ['a fallback with a recovery point', sessionRecoveryInitialPrompt(withPoint)],
  ])('names the prompt as the message to answer in %s', (_name, prompt) => {
    expect(prompt).toMatch(/answer the latest queued follow-up message/i);
    const rewritten = sessionRecoveryInstructionsForQueuedMessage(prompt);
    expect(rewritten).toContain("which is this turn's prompt from the person");
    expect(rewritten).not.toMatch(/wait for and answer/i);
    // The rest of the recovery guidance is unchanged.
    expect(rewritten.slice(0, 60)).toBe(prompt.slice(0, 60));
  });

  it('leaves the continue-task prompt alone', () => {
    const prompt = sessionRecoveryInitialPrompt(null, 'continue_assigned_task');
    expect(sessionRecoveryInstructionsForQueuedMessage(prompt)).toBe(prompt);
  });
});

describe('an Instant fresh start', () => {
  beforeEach(() => projectData.getFreshStartQueuedPrompt.mockReset());

  it("carries the person's queued message and its delivery identity", async () => {
    projectData.getFreshStartQueuedPrompt.mockResolvedValue(queued);
    const start = await instantStartWithQueuedPrompt(env, input, fresh, {
      queuedPromptStart: true,
    });
    expect(projectData.getFreshStartQueuedPrompt).toHaveBeenCalledWith(env, 'project-1', 'chat-1');
    expect(start).toMatchObject({
      protocolVersion: 1,
      deliveryId: 'follow-up-1',
      messageId: 'message-1',
      queuedPrompt: true,
      initialPrompt: queued.content,
    });
    expect(start.injectedInstructions).toContain('SAM bootstrap instructions');
    expect(start.injectedInstructions).toContain("which is this turn's prompt from the person");
  });

  it('keeps the previous start when nothing is queued', async () => {
    projectData.getFreshStartQueuedPrompt.mockResolvedValue(null);
    await expect(
      instantStartWithQueuedPrompt(env, input, fresh, { queuedPromptStart: true })
    ).resolves.toEqual(fresh);
  });

  it('keeps the previous start on a container agent without the capability, without reading', async () => {
    projectData.getFreshStartQueuedPrompt.mockResolvedValue(queued);
    await expect(
      instantStartWithQueuedPrompt(env, input, fresh, {
        sessionRuntimeContract: { supported: true },
      })
    ).resolves.toEqual(fresh);
    expect(projectData.getFreshStartQueuedPrompt).not.toHaveBeenCalled();
  });
});

// Kept apart from the block above: under its beforeEach mockReset, vitest 5.1.2 reported this
// mock's thrown error as the test's failure although the code under test caught it.
describe('a fresh start whose queued message cannot be read', () => {
  it('keeps the previous start, so the wake goes on and the runner delivers the message', async () => {
    projectData.getFreshStartQueuedPrompt.mockImplementationOnce(async () => {
      throw new Error('ProjectData unavailable');
    });
    await expect(
      instantStartWithQueuedPrompt(env, input, fresh, { queuedPromptStart: true })
    ).resolves.toEqual(fresh);
    expect(projectData.getFreshStartQueuedPrompt).toHaveBeenCalled();
  });
});
