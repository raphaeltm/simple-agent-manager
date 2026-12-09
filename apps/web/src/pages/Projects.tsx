import { Alert, Button, EmptyState, PageLayout, SkeletonCard } from '@simple-agent-manager/ui';
import { useState } from 'react';
import { useNavigate } from 'react-router';

import { useAuth } from '../components/AuthProvider';
import { ProjectSummaryCard } from '../components/ProjectSummaryCard';
import { useDeleteProject, useProjectList } from '../hooks/useProjectData';
import { PROJECT_LIST_LIMIT } from '../lib/project-query-config';

export function Projects() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { projects, loading, error, refresh } = useProjectList({
    queryScope: user?.id ?? '',
    limit: PROJECT_LIST_LIMIT,
  });
  const { deleteProject } = useDeleteProject(user?.id ?? '');
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const handleDelete = async (id: string) => {
    try {
      setDeleteError(null);
      await deleteProject(id);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Failed to delete project');
    }
  };

  return (
    <PageLayout title="Projects" maxWidth="xl">
      <div className="flex items-center justify-between gap-3 flex-wrap mb-4">
        <p className="m-0 text-fg-muted flex items-center gap-2">
          Projects are repository-backed planning spaces for backlog tasks and delegation.
        </p>
        <Button onClick={() => navigate('/projects/new')}>New Project</Button>
      </div>

      {error && (
        <div className="mb-3">
          <Alert variant="error" onDismiss={() => void refresh()}>
            {error}
          </Alert>
        </div>
      )}

      {deleteError && (
        <div className="mb-3">
          <Alert variant="error" onDismiss={() => setDeleteError(null)}>
            {deleteError}
          </Alert>
        </div>
      )}

      {loading && projects.length === 0 ? (
        <div
          role="status"
          aria-label="Loading projects"
          aria-busy="true"
          className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4"
        >
          {Array.from({ length: 3 }, (_, i) => (
            <SkeletonCard key={i} lines={2} />
          ))}
        </div>
      ) : error && projects.length === 0 ? null : projects.length === 0 ? (
        <EmptyState
          heading="No projects yet"
          description="Create your first project to start organizing workspaces and tasks."
          action={{ label: 'New Project', onClick: () => navigate('/projects/new') }}
        />
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {projects.map((project) => (
            <ProjectSummaryCard
              key={project.id}
              project={project}
              queryScope={user?.id ?? ''}
              onDelete={handleDelete}
            />
          ))}
        </div>
      )}
    </PageLayout>
  );
}
