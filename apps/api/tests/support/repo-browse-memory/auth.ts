// Authentication is outside the measured operation. The real route, provider resolver,
// Git client, filesystem, traversal, diff and production error handler remain real.
export const getUserId = () => 'fixture-user';
export const requireRepositoryUserAccess = () => Promise.resolve(undefined);
export const requireProjectAccess = () =>
  Promise.resolve({
    id: 'fixture',
    repoProvider: 'artifacts',
    repository: 'https://fixture.git/repo.git',
    artifactsRepoId: 'fixture',
    defaultBranch: 'main',
  });
