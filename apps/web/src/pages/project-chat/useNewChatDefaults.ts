import type { WorkspaceProfile } from '@simple-agent-manager/shared';
import { DEFAULT_WORKSPACE_PROFILE } from '@simple-agent-manager/shared';
import { useState } from 'react';

import type { ProjectContextValue } from '../ProjectContext';

function defaultsOf(project: ProjectContextValue['project']) {
  return {
    workspaceProfile:
      (project?.defaultWorkspaceProfile as WorkspaceProfile | null) ?? DEFAULT_WORKSPACE_PROFILE,
    devcontainerConfigName: project?.defaultDevcontainerConfigName ?? '',
  };
}

/**
 * The project's defaults for a new chat, as they were when the composer opened: a project refetch
 * does not change them.
 *
 * In the installed app the composer can open on a copy of the project saved on the device, whose
 * defaults may be out of date. They are replaced once, when the project itself has loaded.
 */
export function useNewChatDefaults({
  project,
  isSavedCopy = false,
}: Pick<ProjectContextValue, 'project' | 'isSavedCopy'>) {
  const [opened, setOpened] = useState(() => ({ defaults: defaultsOf(project), isSavedCopy }));
  if (opened.isSavedCopy && !isSavedCopy) {
    const loaded = { defaults: defaultsOf(project), isSavedCopy };
    setOpened(loaded);
    return loaded.defaults;
  }
  return opened.defaults;
}
