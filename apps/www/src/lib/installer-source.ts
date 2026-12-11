/**
 * The source commit the installer guide tells a reader to check out.
 *
 * The guide names a full commit ID, never a branch or "the latest tag": what a reader
 * installs is then one fixed revision, and it is the revision this site was built from, so
 * it contains the installer the page describes. The guide's source holds a placeholder line;
 * the Expressive Code plugin in `expressive-code.ts` replaces it when the site is built.
 * GitHub Actions sets GITHUB_SHA for the build (`.github/workflows/deploy-www.yml`).
 */
export const CHECKOUT_PLACEHOLDER = 'git checkout <full commit ID>';

/**
 * The checkout line to show for the placeholder. A local build without a commit keeps the
 * placeholder. A build in CI, which is what gets published, must name a commit: keeping the
 * placeholder there would publish a recipe with nothing pinned.
 */
export function pinnedCheckout(env: Record<string, string | undefined>): string {
  const commit = env.GITHUB_SHA ?? '';
  if (/^[a-f0-9]{40}$/.test(commit)) return `git checkout ${commit}`;
  if (env.GITHUB_ACTIONS === 'true')
    throw new Error(
      'GITHUB_SHA is not a full commit ID, so the installer guide cannot name its source commit.'
    );
  return CHECKOUT_PLACEHOLDER;
}
