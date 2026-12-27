import type { ProjectDetailResponse } from '@simple-agent-manager/shared';
import { describe, expect, it } from 'vitest';

import { projectFromSavedCopy, savedProjectCopy } from '../../../src/lib/query-options/projects';

const PROJECT = {
  id: 'p1',
  name: 'Project',
  repository: 'owner/repo',
  repoProvider: 'github',
  defaultBranch: 'main',
  defaultWorkspaceProfile: 'full',
  defaultDevcontainerConfigName: null,
  multiplayerActive: true,
  userId: 'user-1',
  installationId: 'PRIVATE-installation',
  description: 'PRIVATE-description',
  recentSessions: [{ id: 's1', topic: 'PRIVATE-topic' }],
  recentActivity: [{ id: 'a1', payload: { text: 'PRIVATE-activity' } }],
  aFieldAddedLater: 'PRIVATE-later',
} as unknown as ProjectDetailResponse;

describe('saved project copy', () => {
  it('holds the reviewed fields and nothing the response may add', () => {
    const copy = savedProjectCopy(PROJECT);
    expect(copy).toEqual({
      id: 'p1',
      name: 'Project',
      repository: 'owner/repo',
      repoProvider: 'github',
      defaultBranch: 'main',
      defaultWorkspaceProfile: 'full',
      defaultDevcontainerConfigName: null,
      multiplayerActive: true,
    });
    expect(JSON.stringify(copy)).not.toContain('PRIVATE');
  });

  it('claims nothing about what it left out', () => {
    expect(projectFromSavedCopy(savedProjectCopy(PROJECT))).toMatchObject({
      name: 'Project',
      installationId: null,
      description: null,
      summary: { activeSessionCount: 0 },
    });
  });
});
