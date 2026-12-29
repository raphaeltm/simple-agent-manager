import type { RequiredOs } from '@simple-agent-manager/shared';

export const INSTANT_MACOS_CONFLICT =
  'This task requires macOS. Instant containers run Linux. Choose a runtime that uses your registered Mac or change Required OS.';

/**
 * Managed workspaces run Linux. For a registered machine use the OS recorded at
 * enrollment, never its name, architecture or installed tools. The same predicate
 * runs during selection and inside the atomic reservation (including restart).
 * No user input is interpolated into SQL.
 */
export function requiredOsConditionSql(
  requiredOs: RequiredOs | undefined,
  alias: 'nodes' | 'n' = 'nodes'
): string {
  if (requiredOs === undefined || requiredOs === 'any') return '1';
  if (requiredOs !== 'macos' && requiredOs !== 'linux') return '0';
  const machine = `(${alias}.node_class = 'user-owned' AND EXISTS (
    SELECT 1 FROM machine_enrollments os_enrollment
     WHERE os_enrollment.node_id = ${alias}.id
       AND os_enrollment.user_id = ${alias}.user_id
       AND CASE WHEN json_valid(os_enrollment.facts_json)
                THEN json_extract(os_enrollment.facts_json, '$.os') END
           = '${requiredOs === 'macos' ? 'darwin' : 'linux'}'
  ))`;
  return requiredOs === 'linux' ? `(${alias}.node_class = 'managed' OR ${machine})` : machine;
}
