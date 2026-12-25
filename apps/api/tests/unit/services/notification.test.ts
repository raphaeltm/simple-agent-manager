import { classifyFailure, MAX_NOTIFICATION_BODY_LENGTH } from '@simple-agent-manager/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildActionUrl,
  getChatSessionId,
  getProjectName,
  notifyNeedsInput,
  notifyPrCreated,
  notifyProgress,
  notifyTaskComplete,
  notifyTaskFailed,
  sendNotification,
  sendNotificationOnce,
} from '../../../src/services/notification';

function createMockEnv() {
  const createNotificationMock = vi.fn().mockResolvedValue({
    id: 'test-id',
    type: 'task_complete',
    title: 'Test',
    createdAt: new Date().toISOString(),
  });

  const mockStub = {
    claimNotificationDeduplication: vi.fn().mockResolvedValue(true),
    createNotification: createNotificationMock,
  };

  return {
    env: {
      NOTIFICATION: {
        idFromName: vi.fn((name: string) => ({ name })),
        get: vi.fn(() => mockStub),
      },
      DATABASE: {
        prepare: vi.fn(() => ({
          bind: vi.fn(() => ({
            first: vi.fn().mockResolvedValue({ name: 'Test Project' }),
          })),
        })),
      },
    } as any,
    createNotificationMock,
    mockStub,
  };
}

describe('Notification Service', () => {
  let env: any;
  let createNotificationMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    const mock = createMockEnv();
    env = mock.env;
    createNotificationMock = mock.createNotificationMock;
  });

  describe('sendNotification', () => {
    it('should resolve the correct DO by userId', async () => {
      await sendNotification(env, 'user-123', {
        type: 'task_complete',
        urgency: 'medium',
        title: 'Test notification',
      });

      expect(env.NOTIFICATION.idFromName).toHaveBeenCalledWith('user-123');
      expect(env.NOTIFICATION.get).toHaveBeenCalled();
      expect(createNotificationMock).toHaveBeenCalledWith('user-123', {
        type: 'task_complete',
        urgency: 'medium',
        title: 'Test notification',
      });
    });
  });

  describe('sendNotificationOnce', () => {
    it('creates only when the per-user Durable Object claim succeeds', async () => {
      const first = await sendNotificationOnce(
        env,
        'user-123',
        'cron-failure:node_cleanup',
        10_000,
        { type: 'cron_failure', urgency: 'high', title: 'Sweep failed' },
        1_000
      );
      expect(first).toBe(true);
      expect(createNotificationMock).toHaveBeenCalledTimes(1);

      const stub = env.NOTIFICATION.get();
      stub.claimNotificationDeduplication.mockResolvedValue(false);
      const second = await sendNotificationOnce(
        env,
        'user-123',
        'cron-failure:node_cleanup',
        10_000,
        { type: 'cron_failure', urgency: 'high', title: 'Sweep failed' },
        1_001
      );
      expect(second).toBe(false);
      expect(createNotificationMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('getProjectName', () => {
    it('should return the project name from D1 and bind the correct projectId', async () => {
      const firstMock = vi.fn().mockResolvedValue({ name: 'Test Project' });
      const bindMock = vi.fn(() => ({ first: firstMock }));
      env.DATABASE.prepare = vi.fn(() => ({ bind: bindMock }));

      const name = await getProjectName(env, 'proj-42');
      expect(name).toBe('Test Project');
      expect(env.DATABASE.prepare).toHaveBeenCalledWith('SELECT name FROM projects WHERE id = ?');
      expect(bindMock).toHaveBeenCalledWith('proj-42');
    });

    it('should return the projectId as fallback when project is not found', async () => {
      env.DATABASE.prepare = vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn().mockResolvedValue(null),
        })),
      }));
      const name = await getProjectName(env, 'unknown-proj');
      expect(name).toBe('unknown-proj');
    });

    it('should return the projectId as fallback when D1 query fails', async () => {
      env.DATABASE.prepare = vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn().mockRejectedValue(new Error('D1 error')),
        })),
      }));
      const name = await getProjectName(env, 'error-proj');
      expect(name).toBe('error-proj');
    });
  });

  describe('notifyTaskComplete', () => {
    it('should create a task_complete notification with PR URL', async () => {
      await notifyTaskComplete(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Fix the bug',
        outputPrUrl: 'https://github.com/org/repo/pull/42',
        outputBranch: 'fix-bug',
      });

      expect(createNotificationMock).toHaveBeenCalledWith(
        'user-123',
        expect.objectContaining({
          type: 'task_complete',
          urgency: 'medium',
          title: 'Task completed: Fix the bug',
          projectId: 'proj-1',
          taskId: 'task-1',
          actionUrl: '/projects/proj-1',
        })
      );

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.body).toContain('PR ready for review');
    });

    it('should include projectName in metadata', async () => {
      await notifyTaskComplete(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Fix the bug',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.metadata.projectName).toBe('My Project');
    });

    it('should create notification with branch fallback when no PR URL', async () => {
      await notifyTaskComplete(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Add feature',
        outputBranch: 'sam/add-feature',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.body).toContain('Output on branch');
    });

    it('should use generic body when neither PR URL nor branch provided', async () => {
      await notifyTaskComplete(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Clean up code',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.body).toBe('Task finished successfully');
    });

    it('should truncate long task titles', async () => {
      const longTitle = 'A'.repeat(200);
      await notifyTaskComplete(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: longTitle,
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.title.length).toBeLessThanOrEqual(100);
    });
  });

  describe('notifyTaskFailed', () => {
    it('should create an error notification with high urgency', async () => {
      await notifyTaskFailed(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Deploy to prod',
        errorMessage: 'Build failed: syntax error',
      });

      expect(createNotificationMock).toHaveBeenCalledWith(
        'user-123',
        expect.objectContaining({
          type: 'error',
          urgency: 'high',
          title: 'Task failed: Deploy to prod',
          body: classifyFailure('Build failed: syntax error').explanation,
        })
      );
    });

    it('never puts the raw error text in the body', async () => {
      await notifyTaskFailed(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Deploy to prod',
        errorMessage: 'git push failed: https://x:ghp_CANARYsecretTOKEN0123456789@github.com/o/r',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(JSON.stringify(call)).not.toContain('ghp_CANARY');
      expect(call.body).toBe(
        classifyFailure('git push failed: https://x:ghp_CANARYsecretTOKEN0123456789@github.com/o/r')
          .explanation
      );
    });

    it('should include projectName in metadata', async () => {
      await notifyTaskFailed(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Deploy to prod',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.metadata.projectName).toBe('My Project');
    });

    it('names its inbox item in metadata so open inboxes refresh, and only when there is one', async () => {
      const { notificationTouchesInbox } = await import('@simple-agent-manager/shared');
      await notifyTaskFailed(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Deploy to prod',
        inboxRef: 'ask:err-1',
      });
      await notifyTaskFailed(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-2',
        taskTitle: 'No item',
      });

      const [withRef, without] = createNotificationMock.mock.calls.map((c) => c[1]);
      expect(withRef.metadata.inboxRef).toBe('ask:err-1');
      expect(notificationTouchesInbox(withRef.type, withRef.metadata)).toBe(true);
      expect(without.metadata).not.toHaveProperty('inboxRef');
      expect(notificationTouchesInbox(without.type, without.metadata)).toBe(false);
    });

    it('should use the unknown-failure sentence when no error is provided', async () => {
      await notifyTaskFailed(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Test task',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.body).toBe(classifyFailure(undefined).explanation);
    });
  });

  describe('notifyPrCreated', () => {
    it('should create pr_created notification with correct actionUrl, body, and metadata', async () => {
      await notifyPrCreated(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Add tests',
        prUrl: 'https://github.com/org/repo/pull/99',
        branchName: 'sam/add-tests',
      });

      expect(createNotificationMock).toHaveBeenCalledWith(
        'user-123',
        expect.objectContaining({
          type: 'pr_created',
          urgency: 'medium',
          title: 'PR created: Add tests',
          body: 'Pull request is ready for review',
          actionUrl: '/projects/proj-1',
          metadata: {
            projectName: 'My Project',
            prUrl: 'https://github.com/org/repo/pull/99',
            branchName: 'sam/add-tests',
          },
        })
      );
      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.sessionId).toBeUndefined();
    });
  });

  describe('notifyNeedsInput', () => {
    it('should create needs_input notification with high urgency', async () => {
      await notifyNeedsInput(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Deploy to prod',
        context: 'I need approval to proceed with the database migration',
        category: 'approval',
        options: ['Approve', 'Reject', 'Defer'],
      });

      expect(createNotificationMock).toHaveBeenCalledWith(
        'user-123',
        expect.objectContaining({
          type: 'needs_input',
          urgency: 'high',
          title: 'Approval needed: Deploy to prod',
          body: 'I need approval to proceed with the database migration',
          projectId: 'proj-1',
          taskId: 'task-1',
          actionUrl: '/projects/proj-1',
          metadata: {
            projectName: 'My Project',
            category: 'approval',
            options: ['Approve', 'Reject', 'Defer'],
          },
        })
      );
    });

    it('a heading replaces "<label> needed" (an inbox result item)', async () => {
      await notifyNeedsInput(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Compare hosting costs',
        context: 'Hetzner is about a third of the price for the same machines.',
        attentionMarkerId: 'ask-1',
        heading: 'Result ready',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.title).toBe('Result ready: Compare hosting costs');
      expect(call.title).not.toContain('needed');
      expect(call.body).toBe('Hetzner is about a third of the price for the same machines.');
    });

    it('should use generic label when no category provided', async () => {
      await notifyNeedsInput(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Fix bug',
        context: 'I found multiple approaches, which do you prefer?',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.title).toContain('Input needed');
      expect(call.metadata.category).toBeNull();
      expect(call.metadata.options).toBeNull();
    });

    it('should truncate long context in body', async () => {
      const longContext = 'A'.repeat(1000);
      await notifyNeedsInput(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Task',
        context: longContext,
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.body!.length).toBeLessThanOrEqual(MAX_NOTIFICATION_BODY_LENGTH);
    });
  });

  describe('notifyProgress', () => {
    it('should create progress notification with low urgency', async () => {
      await notifyProgress(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Implement feature',
        message: 'Completed step 3 of 5: database schema migration',
      });

      expect(createNotificationMock).toHaveBeenCalledWith(
        'user-123',
        expect.objectContaining({
          type: 'progress',
          urgency: 'low',
          title: 'Progress: Implement feature',
          body: 'Completed step 3 of 5: database schema migration',
          projectId: 'proj-1',
          taskId: 'task-1',
          actionUrl: '/projects/proj-1',
        })
      );
    });

    it('should include projectName in metadata', async () => {
      await notifyProgress(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Implement feature',
        message: 'Step done',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.metadata.projectName).toBe('My Project');
    });

    it('should truncate long messages in body', async () => {
      const longMessage = 'B'.repeat(1000);
      await notifyProgress(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Task',
        message: longMessage,
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.body!.length).toBeLessThanOrEqual(MAX_NOTIFICATION_BODY_LENGTH);
    });

    it('should store fullMessage in metadata when provided', async () => {
      const fullText = 'This is a very long progress update that exceeds the body limit';
      await notifyProgress(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Task',
        message: 'Short body',
        fullMessage: fullText,
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.metadata.fullMessage).toBe(fullText);
      expect(call.metadata.projectName).toBe('My Project');
    });

    it('should not include fullMessage in metadata when not provided', async () => {
      await notifyProgress(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Task',
        message: 'Short body',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.metadata.fullMessage).toBeUndefined();
      expect(call.metadata.projectName).toBe('My Project');
    });
  });

  describe('buildActionUrl', () => {
    it('should include sessionId in URL when provided', () => {
      expect(buildActionUrl('proj-1', 'session-42')).toBe('/projects/proj-1/chat/session-42');
    });

    it('should fall back to project URL when sessionId is null', () => {
      expect(buildActionUrl('proj-1', null)).toBe('/projects/proj-1');
    });

    it('should fall back to project URL when sessionId is undefined', () => {
      expect(buildActionUrl('proj-1', undefined)).toBe('/projects/proj-1');
    });

    it('should fall back to project URL when sessionId is empty string', () => {
      expect(buildActionUrl('proj-1', '')).toBe('/projects/proj-1');
    });
  });

  describe('actionUrl deep-links to chat session — regression guard', () => {
    it('notifyTaskComplete includes sessionId in actionUrl and payload', async () => {
      await notifyTaskComplete(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Fix bug',
        sessionId: 'sess-abc',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.actionUrl).toBe('/projects/proj-1/chat/sess-abc');
      expect(call.sessionId).toBe('sess-abc');
    });

    it('notifyTaskFailed includes sessionId in actionUrl and payload', async () => {
      await notifyTaskFailed(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Deploy',
        sessionId: 'sess-abc',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.actionUrl).toBe('/projects/proj-1/chat/sess-abc');
      expect(call.sessionId).toBe('sess-abc');
    });

    it('notifyNeedsInput includes sessionId in actionUrl and payload', async () => {
      await notifyNeedsInput(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Deploy',
        context: 'Need approval',
        sessionId: 'sess-abc',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.actionUrl).toBe('/projects/proj-1/chat/sess-abc');
      expect(call.sessionId).toBe('sess-abc');
    });

    it('notifyProgress includes sessionId in actionUrl and payload', async () => {
      await notifyProgress(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Feature',
        message: 'Step done',
        sessionId: 'sess-abc',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.actionUrl).toBe('/projects/proj-1/chat/sess-abc');
      expect(call.sessionId).toBe('sess-abc');
    });

    it('notifyTaskComplete falls back to project URL when sessionId absent', async () => {
      await notifyTaskComplete(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Fix bug',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.actionUrl).toBe('/projects/proj-1');
      expect(call.sessionId).toBeUndefined();
    });

    it('notifyTaskFailed falls back to project URL when sessionId absent', async () => {
      await notifyTaskFailed(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Deploy',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.actionUrl).toBe('/projects/proj-1');
      expect(call.sessionId).toBeUndefined();
    });

    it('notifyNeedsInput falls back to project URL when sessionId absent', async () => {
      await notifyNeedsInput(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Deploy',
        context: 'Need approval',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.actionUrl).toBe('/projects/proj-1');
      expect(call.sessionId).toBeUndefined();
    });

    it('notifyProgress falls back to project URL when sessionId absent', async () => {
      await notifyProgress(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Feature',
        message: 'Step done',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.actionUrl).toBe('/projects/proj-1');
      expect(call.sessionId).toBeUndefined();
    });

    it('notifyPrCreated includes sessionId in actionUrl and payload', async () => {
      await notifyPrCreated(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Add tests',
        prUrl: 'https://github.com/org/repo/pull/99',
        sessionId: 'sess-abc',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.actionUrl).toBe('/projects/proj-1/chat/sess-abc');
      expect(call.sessionId).toBe('sess-abc');
    });

    it('notifyPrCreated falls back to project URL when sessionId absent', async () => {
      await notifyPrCreated(env, 'user-123', {
        projectId: 'proj-1',
        projectName: 'My Project',
        taskId: 'task-1',
        taskTitle: 'Add tests',
        prUrl: 'https://github.com/org/repo/pull/99',
      });

      const call = createNotificationMock.mock.calls[0]![1];
      expect(call.actionUrl).toBe('/projects/proj-1');
      expect(call.sessionId).toBeUndefined();
    });
  });

  describe('getChatSessionId', () => {
    it('should return chatSessionId from the workspace', async () => {
      const firstMock = vi.fn().mockResolvedValue({ chat_session_id: 'sess-42' });
      const bindMock = vi.fn(() => ({ first: firstMock }));
      env.DATABASE.prepare = vi.fn(() => ({ bind: bindMock }));

      const sessionId = await getChatSessionId(env, 'ws-1');
      expect(sessionId).toBe('sess-42');
      expect(env.DATABASE.prepare).toHaveBeenCalledWith(
        'SELECT chat_session_id FROM workspaces WHERE id = ?'
      );
      expect(bindMock).toHaveBeenCalledWith('ws-1');
    });

    it('should return null when workspace not found', async () => {
      env.DATABASE.prepare = vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn().mockResolvedValue(null),
        })),
      }));
      const sessionId = await getChatSessionId(env, 'ws-unknown');
      expect(sessionId).toBeNull();
    });

    it('should return null when workspace has no chatSessionId', async () => {
      env.DATABASE.prepare = vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn().mockResolvedValue({ chat_session_id: null }),
        })),
      }));
      const sessionId = await getChatSessionId(env, 'ws-no-session');
      expect(sessionId).toBeNull();
    });

    it('should return null when D1 query fails', async () => {
      env.DATABASE.prepare = vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn().mockRejectedValue(new Error('D1 error')),
        })),
      }));
      const sessionId = await getChatSessionId(env, 'ws-error');
      expect(sessionId).toBeNull();
    });

    it('should return empty string as-is when chat_session_id is empty string', async () => {
      env.DATABASE.prepare = vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn().mockResolvedValue({ chat_session_id: '' }),
        })),
      }));
      const sessionId = await getChatSessionId(env, 'ws-empty');
      expect(sessionId).toBe('');
    });
  });

  describe('projectName in metadata — regression guard', () => {
    // MAINTENANCE: If you add a new notifyX helper to notification.ts,
    // you MUST add it to the array below. This guard ensures every helper
    // includes projectName in metadata so the frontend can display project names.
    it('every notification helper includes projectName in metadata', async () => {
      const helpers = [
        () =>
          notifyTaskComplete(env, 'u', {
            projectId: 'p',
            projectName: 'PN',
            taskId: 't',
            taskTitle: 'T',
          }),
        () =>
          notifyTaskFailed(env, 'u', {
            projectId: 'p',
            projectName: 'PN',
            taskId: 't',
            taskTitle: 'T',
          }),
        () =>
          notifyPrCreated(env, 'u', {
            projectId: 'p',
            projectName: 'PN',
            taskId: 't',
            taskTitle: 'T',
            prUrl: 'http://x',
          }),
        () =>
          notifyNeedsInput(env, 'u', {
            projectId: 'p',
            projectName: 'PN',
            taskId: 't',
            taskTitle: 'T',
            context: 'c',
          }),
        () =>
          notifyProgress(env, 'u', {
            projectId: 'p',
            projectName: 'PN',
            taskId: 't',
            taskTitle: 'T',
            message: 'm',
          }),
      ];

      for (const helper of helpers) {
        createNotificationMock.mockClear();
        await helper();
        const call = createNotificationMock.mock.calls[0]![1];
        expect(call.metadata).toBeDefined();
        expect(call.metadata.projectName).toBe('PN');
      }
    });
  });
});
