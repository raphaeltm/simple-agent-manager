import type { ProjectDetailResponse } from '@simple-agent-manager/shared';
import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { useNewChatDefaults } from '../../../../src/pages/project-chat/useNewChatDefaults';

const project = (defaultWorkspaceProfile: string, defaultDevcontainerConfigName: string) =>
  ({ defaultWorkspaceProfile, defaultDevcontainerConfigName }) as ProjectDetailResponse;

const open = (first: ProjectDetailResponse, isSavedCopy: boolean) =>
  renderHook((context) => useNewChatDefaults(context), {
    initialProps: { project: first, isSavedCopy },
  });

describe('useNewChatDefaults', () => {
  it('keeps the defaults the composer opened with when the project is refetched', () => {
    const { result, rerender } = open(project('full', 'web'), false);
    rerender({ project: project('lightweight', 'api'), isSavedCopy: false });
    expect(result.current).toEqual({ workspaceProfile: 'full', devcontainerConfigName: 'web' });
  });

  it('takes the loaded defaults once after opening on a saved copy, then keeps them', () => {
    const { result, rerender } = open(project('full', 'old'), true);
    expect(result.current).toEqual({ workspaceProfile: 'full', devcontainerConfigName: 'old' });

    rerender({ project: project('lightweight', 'new'), isSavedCopy: false });
    const loaded = { workspaceProfile: 'lightweight', devcontainerConfigName: 'new' };
    expect(result.current).toEqual(loaded);

    rerender({ project: project('full', 'newer'), isSavedCopy: false });
    expect(result.current).toEqual(loaded);
  });
});
