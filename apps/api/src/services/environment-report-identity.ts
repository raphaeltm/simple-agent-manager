/**
 * Server-issued identity for agent reports, independent of agent text and field truncation.
 * These are admin-visible reports, not automatically admitted platform incidents.
 */
export const ENVIRONMENT_REPORT_ID_PREFIX = 'environment-report:';
/** Fixed SQL only: shared by incident admission and retention priority. */
export const ENVIRONMENT_REPORT_SQL = "(source = 'api' AND id GLOB 'environment-report:*')";
