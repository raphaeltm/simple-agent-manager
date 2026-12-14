/**
 * Which steps of a takeover's infrastructure preview the takeover may perform
 * (installer-engine-adoption.ts, `refuseResourceChanges`). Only the step's operation, resource
 * address and changed property names are read: a diff's values can be resource state, including
 * raw key material, so none of them reach a refusal line.
 */

/**
 * Pulumi operations that change nothing. Anything else (create, delete, replace, import, discard
 * and their variants) means the stack is not the deployment the owner described, or the approved
 * source would reshape it, so the takeover stops before `pulumi up`.
 */
const TAKEOVER_UNCHANGING_OPERATIONS = new Set(['same', 'read', 'refresh']);
const PAGES_PROJECT_TYPE = 'cloudflare:index/pagesProject:PagesProject';
/**
 * The one in-place update a takeover may perform is to the Pages project, and only to the
 * properties below. None of them is set by `infra/resources/pages.ts` (it sets `accountId`,
 * `name` and `productionBranch`), so a difference in them is the provider's view of Cloudflare,
 * not a reconfiguration the approved source asks for:
 *
 * - `canonicalDeployment`, `latestDeployment`: the provider tracks the deployment records, and
 *   each web deploy replaces them (production deploy run 45661601817).
 * - `buildConfig`, `buildImageAutoUpgrade` (`PAGES_UNUSED_BUILD_SETTINGS`): settings for Pages
 *   projects Cloudflare builds from a connected git repository. SAM uploads a finished build (`wrangler pages deploy`), so they do
 *   nothing. For a project created before the provider began writing them (staging 1's, created
 *   2026-03-01), Cloudflare reports them differently from what the provider plans, so every
 *   deploy reports an update of them and nothing changes: deploy run 49186833451 "updated" the
 *   project and the next refreshing preview (run 49188598771) named the same two properties.
 *
 * An update of the Pages project that names any other property, such as `productionBranch` (a
 * stack option this job cannot see), is a real reconfiguration and is refused, as is an update
 * that names no property at all, and an in-place update of anything else (a database, bucket,
 * lifecycle rule, DNS record, route, key or certificate). A fork whose source sets `buildConfig` in
 * `infra/resources/pages.ts` would pass this check for a direct-upload project, where the setting
 * still does nothing; it is the approved source, which the owner reviewed.
 */
const PAGES_DEPLOYMENT_RECORDS = new Set(['canonicalDeployment', 'latestDeployment']);
/**
 * Allowed only for a project with no connected git repository, read from the step's prior state
 * (`source` absent or null), because on a git-built project the update would replace build
 * settings someone set in the dashboard. Only that emptiness is derived from the state; none of
 * its values reach a refusal line. A step without a prior state is treated as git-built.
 */
const PAGES_UNUSED_BUILD_SETTINGS = new Set(['buildConfig', 'buildImageAutoUpgrade']);
const MAX_CHANGED_PROPERTIES = 6;

/**
 * The top-level properties an update step names; undefined when it names none. Both of Pulumi's
 * reports count: `detailedDiff` (property paths, absent when the provider gives no detail) and
 * `diffReasons` (top-level names). Their union is used, so a property either one names cannot be
 * hidden by the other.
 */
function changedProperties(step: unknown): string[] | undefined {
  const { detailedDiff, diffReasons } = (step ?? {}) as {
    detailedDiff?: unknown;
    diffReasons?: unknown;
  };
  const roots = new Set<string>();
  if (detailedDiff && typeof detailedDiff === 'object' && !Array.isArray(detailedDiff))
    for (const path of Object.keys(detailedDiff)) roots.add(path.split(/[.[]/, 1)[0] ?? path);
  if (Array.isArray(diffReasons))
    for (const reason of diffReasons)
      if (typeof reason === 'string' && reason) roots.add(reason.split(/[.[]/, 1)[0] ?? reason);
  return roots.size ? [...roots].sort((a, b) => a.localeCompare(b)) : undefined;
}

/** Whether an update changes only Pages project properties no takeover needs to protect. */
function isRoutinePagesUpdate(step: unknown, changed: string[] | undefined): boolean {
  if (urnParts((step as { urn?: unknown }).urn)?.type !== PAGES_PROJECT_TYPE || !changed)
    return false;
  const directUpload = hasNoGitSource(step);
  return changed.every(
    (property) =>
      PAGES_DEPLOYMENT_RECORDS.has(property) ||
      (directUpload && PAGES_UNUSED_BUILD_SETTINGS.has(property))
  );
}

/** Whether the step's prior state shows a project with no connected git repository. */
function hasNoGitSource(step: unknown): boolean {
  const outputs = (step as { oldState?: { outputs?: unknown } | null }).oldState?.outputs;
  if (!outputs || typeof outputs !== 'object' || Array.isArray(outputs)) return false;
  const source = (outputs as { source?: unknown }).source;
  return source === undefined || source === null;
}

/** `urn:pulumi:<stack>::<project>::<type>::<name>` as its type and name. */
function urnParts(urn: unknown): { type: string; name: string } | undefined {
  if (typeof urn !== 'string') return undefined;
  const parts = urn.split('::');
  return parts.length >= 4 ? { type: parts[2], name: parts.slice(3).join('::') } : undefined;
}

function urnLabel(urn: unknown): string {
  const parts = urnParts(urn);
  return parts ? `${parts.type} ${parts.name}` : 'unknown resource';
}

/**
 * The steps of a `pulumi preview --json` document that a takeover must not perform, one line each
 * (`<operation> <type> <name>`). Throws on a document that is not a preview, so an unreadable
 * preview can never pass as an empty one.
 */
export function refusedTakeoverSteps(preview: unknown): string[] {
  if (
    !preview ||
    typeof preview !== 'object' ||
    !Array.isArray((preview as { steps?: unknown }).steps)
  )
    throw new Error('Invalid infrastructure preview');
  const refused: string[] = [];
  for (const step of (preview as { steps: unknown[] }).steps) {
    const line = refusedTakeoverStep(step);
    if (line) refused.push(line);
  }
  return refused;
}

/** The refusal line for one preview step, or undefined when a takeover may perform it. */
function refusedTakeoverStep(step: unknown): string | undefined {
  const op = (step as { op?: unknown } | null)?.op;
  if (typeof op !== 'string') throw new Error('Invalid infrastructure preview');
  if (TAKEOVER_UNCHANGING_OPERATIONS.has(op)) return undefined;
  const urn = (step as { urn?: unknown }).urn;
  if (op !== 'update') return `${op} ${urnLabel(urn)}`;
  const changed = changedProperties(step);
  if (isRoutinePagesUpdate(step, changed)) return undefined;
  return `${op} ${urnLabel(urn)}${changedSuffix(changed)}`;
}

/** The properties an update would change, by name only: the diff's values can be resource state. */
function changedSuffix(changed: string[] | undefined): string {
  if (!changed) return '';
  const shown = changed.slice(0, MAX_CHANGED_PROPERTIES).join(', ');
  return ` (changes: ${shown}${changed.length > MAX_CHANGED_PROPERTIES ? ', …' : ''})`;
}
