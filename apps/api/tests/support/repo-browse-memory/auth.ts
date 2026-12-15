// Authentication is outside the measured operation. The real route, provider resolver,
// Git client, filesystem, traversal, diff and production error handler remain real.
export const getUserId = () => 'fixture-user';
export const requireRepositoryUserAccess = async () => undefined;
export const requireProjectAccess = async () => ({
  id: 'fixture',
  repoProvider: 'artifacts',
  repository: 'https://fixture.git/repo.git',
  artifactsRepoId: 'fixture',
  defaultBranch: 'main',
});
