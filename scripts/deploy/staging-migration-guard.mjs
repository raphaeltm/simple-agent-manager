// Keeps branches that add a Durable Object migration off the primary staging installation.
// Durable Object migrations only move forward: once a branch deploys tag vN+1 to an
// installation, every main-based deploy (history ending at vN) fails the migration preflight
// there (scripts/deploy/durable-object-migrations.ts) until that branch merges or a person
// resets the installation. Such branches verify on staging2 (staging reference, "Branches that
// add a Durable Object migration"). The logic behind check-staging-do-migrations.mjs.

export const WRANGLER_TOML = 'apps/api/wrangler.toml';
export const PRIMARY_INSTALLATION = 'staging';
// Tags in [[migrations]] order. Fails closed on anything it cannot read unambiguously.
export function migrationTags(toml, source) {
  if (typeof toml !== 'string' || toml.length === 0)
    throw new Error(`${source}: empty wrangler.toml`);
  const blocks = toml.match(/^\[\[migrations\]\][ \t]*$/gm)?.length ?? 0;
  const tags = [
    ...toml.matchAll(/^\[\[migrations\]\][ \t]*\r?\n[ \t]*tag[ \t]*=[ \t]*"([^"\n]+)"/gm),
  ].map((match) => match[1]);
  if (blocks === 0 || tags.length !== blocks)
    throw new Error(
      `${source}: cannot read every [[migrations]] tag (${tags.length} of ${blocks})`
    );
  return tags;
}

export function newMigrationTags(branchToml, mainToml) {
  const main = new Set(migrationTags(mainToml, 'origin/main'));
  return migrationTags(branchToml, 'branch').filter((tag) => !main.has(tag));
}

// Returns null when the deploy may proceed, or the refusal message.
export function checkInstallation({ installation, action, branchToml, mainToml }) {
  if (installation !== PRIMARY_INSTALLATION || action !== 'deploy') return null;
  const added = newMigrationTags(branchToml, mainToml);
  if (added.length === 0) return null;
  return `This branch adds Durable Object migration tag(s) ${added.join(', ')} that origin/main does not have. Deploying it to primary staging would block every main-based branch there until it merges (migrations only move forward). Deploy it to staging2 instead, and only if you intend to merge it: until it merges, main-based deploys fail on staging2 too, and only a person can reset it.`;
}
