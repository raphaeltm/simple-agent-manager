import type { ProjectDetailResponse } from '@simple-agent-manager/shared';
import { createContext, useContext } from 'react';

export interface ProjectContextValue {
  projectId: string;
  project: ProjectDetailResponse | null;
  /** `project` is the short copy saved on this device; its details have not loaded yet. */
  isSavedCopy?: boolean;
  reload: () => Promise<void>;
}

export const ProjectContext = createContext<ProjectContextValue | null>(null);

export function useProjectContext(): ProjectContextValue {
  const ctx = useContext(ProjectContext);
  if (!ctx) {
    throw new Error('useProjectContext must be used within a ProjectContext.Provider');
  }
  return ctx;
}
