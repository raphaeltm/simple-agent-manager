import { validateTunnelVariables } from './tunnel';
import type { CloudInitVariables, CloudProvider } from './variables';
import { VALID_CLOUD_PROVIDERS } from './variables';

// --- Validation patterns for shell-embedded variables ---

/** Alphanumeric, hyphens, underscores (IDs like nodeId, projectId, etc.) */
const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;

/** Full lowercase Git commit SHA used for immutable VM-agent releases. */
const VM_AGENT_RELEASE_RE = /^[0-9a-f]{40}$/;

/** Valid hostname: alphanumeric, hyphens, dots */
const SAFE_HOSTNAME_RE = /^[a-zA-Z0-9.-]+$/;

/** Numeric positive integer */
const NUMERIC_RE = /^[0-9]+$/;

/** Highest workspace build queue depth accepted in cloud-init variables. */
const WORKSPACE_BUILD_QUEUE_DEPTH_MAX = 16;

/** journald size values: digits + optional K/M/G/T suffix */
const JOURNALD_SIZE_RE = /^[0-9]+[KMGT]?$/;

/** journald time span: digits + time unit */
const JOURNALD_TIME_RE = /^[0-9]+(us|ms|s|min|h|day|week|month|year)$/;

/** URL must start with https:// and contain only safe characters.
 * Excludes $ (systemd variable expansion) and ' (shell quoting risk). */
const SAFE_URL_RE = /^https:\/\/[a-zA-Z0-9._~:/?#[\]@!&()*+,;=-]+$/;

/** callbackToken: JWT format (base64url segments separated by dots) */
const SAFE_TOKEN_RE = /^[a-zA-Z0-9_.\-/+=]+$/;

/** Boolean strings accepted by the VM agent config loader. */
const BOOLEAN_RE = /^(true|false)$/;
const DOCKER_MODE_RE = /^rootless$/;

/** Simple email syntax for ACME account contact, excluding whitespace/control chars. */
const SAFE_EMAIL_RE = /^[a-zA-Z0-9.!#$%&*+/=?^_`{|}~-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

/** Deployment compose command: executable plus optional space-separated args, no shell metacharacters. */
const SAFE_DEPLOY_COMPOSE_CMD_RE = /^[a-zA-Z0-9_./:-]+(?: [a-zA-Z0-9_./:-]+)*$/;

/** Go duration syntax accepted for deployment health timeout (e.g. 5m, 1m30s). */
const GO_DURATION_RE = /^(?:[0-9]+(?:ns|us|ms|s|m|h))+$/;

/** Absolute Linux path without whitespace or shell metacharacters. */
const SAFE_ABSOLUTE_PATH_RE = /^\/[a-zA-Z0-9._/-]+$/;

function isSafeAbsolutePath(value: string): boolean {
  if (!SAFE_ABSOLUTE_PATH_RE.test(value) || value.includes('//')) {
    return false;
  }
  return value.split('/').every((segment) => segment !== '.' && segment !== '..');
}

/**
 * Validate all CloudInitVariables before they are embedded into shell/YAML.
 * Throws an error describing the first invalid field found.
 */
export function validateCloudInitVariables(variables: CloudInitVariables): void {
  const errors: string[] = [];

  for (const name of [
    'agentDownloadTimeoutSeconds',
    'certMaxAttempts',
    'certBaseDelaySeconds',
    'certMaxDelaySeconds',
    'certRequestTimeoutSeconds',
  ] as const) {
    const value = variables[name];
    if (
      value !== undefined &&
      (!NUMERIC_RE.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1)
    ) {
      errors.push(`${name}: must be a positive integer`);
    }
  }

  // Required fields
  if (!variables.nodeId || !SAFE_ID_RE.test(variables.nodeId)) {
    errors.push(`nodeId: must match ${SAFE_ID_RE} (got ${JSON.stringify(variables.nodeId)})`);
  }
  for (const name of ['nodeUserId', 'nodeRuntimeIncarnationId'] as const) {
    if (variables[name] !== undefined && !SAFE_ID_RE.test(variables[name])) {
      errors.push(`${name}: must contain only safe identifier characters`);
    }
  }
  if (!variables.hostname || !SAFE_HOSTNAME_RE.test(variables.hostname)) {
    errors.push(
      `hostname: must match ${SAFE_HOSTNAME_RE} (got ${JSON.stringify(variables.hostname)})`
    );
  }
  if (!variables.controlPlaneUrl || !SAFE_URL_RE.test(variables.controlPlaneUrl)) {
    errors.push(
      `controlPlaneUrl: must be a valid HTTPS URL (got ${JSON.stringify(variables.controlPlaneUrl)})`
    );
  }
  if (!variables.jwksUrl || !SAFE_URL_RE.test(variables.jwksUrl)) {
    errors.push(`jwksUrl: must be a valid HTTPS URL (got ${JSON.stringify(variables.jwksUrl)})`);
  }
  if (!variables.callbackToken || !SAFE_TOKEN_RE.test(variables.callbackToken)) {
    // Never echo the value: it is a signed credential, and this message reaches node error
    // fields, logs and the tunnel journal's last_error.
    errors.push(
      `callbackToken: must contain only safe token characters (length ${variables.callbackToken?.length ?? 0})`
    );
  }

  // Optional settings use their default when omitted or empty. Required fields
  // and credentials with redacted diagnostics are checked separately above.
  function optional(
    name: keyof CloudInitVariables,
    valid: RegExp | ((value: string) => boolean),
    requirement: string
  ) {
    const value = variables[name];
    if (value === undefined || value === '') return;
    if (!(typeof valid === 'function' ? valid(value) : valid.test(value))) {
      errors.push(`${name}: must ${requirement} (got ${JSON.stringify(value)})`);
    }
  }

  function range(name: keyof CloudInitVariables, min: number, max: number) {
    optional(
      name,
      (value) => NUMERIC_RE.test(value) && Number(value) >= min && Number(value) <= max,
      `be numeric ${min}-${max}`
    );
  }

  range('vmAgentPort', 1, 65535);
  optional('vmAgentRequiredVersion', VM_AGENT_RELEASE_RE, 'be a full lowercase Git commit SHA');
  optional(
    'cfIpFetchTimeout',
    (value) => NUMERIC_RE.test(value) && Number(value) >= 1,
    'be a positive integer'
  );
  for (const name of ['projectId', 'chatSessionId', 'taskId'] as const) {
    optional(name, SAFE_ID_RE, `match ${SAFE_ID_RE}`);
  }
  optional(
    'taskMode',
    (value) => value === 'task' || value === 'conversation',
    "be 'task' or 'conversation'"
  );
  optional(
    'provider',
    (value) => VALID_CLOUD_PROVIDERS.includes(value as CloudProvider),
    `be one of ${VALID_CLOUD_PROVIDERS.join(', ')}`
  );
  optional('logJournalMaxUse', JOURNALD_SIZE_RE, `match ${JOURNALD_SIZE_RE}`);
  optional('logJournalKeepFree', JOURNALD_SIZE_RE, `match ${JOURNALD_SIZE_RE}`);
  optional('logJournalMaxRetention', JOURNALD_TIME_RE, `match ${JOURNALD_TIME_RE}`);
  optional(
    'dockerDnsServers',
    isValidDockerDnsServers,
    'be a JSON fragment containing valid quoted IPv4 addresses'
  );
  optional('devcontainerCacheEnabled', BOOLEAN_RE, 'be "true" or "false"');
  optional('dockerMode', DOCKER_MODE_RE, 'be "rootless"');
  range('workspaceBuildQueueDepth', 1, WORKSPACE_BUILD_QUEUE_DEPTH_MAX);
  optional('originCaCertificateUrl', SAFE_URL_RE, 'be a valid HTTPS URL');
  range('swapSizeMb', 0, 65536);
  range('swapSwappiness', 0, 100);
  range('vmAgentMemoryReserveMb', 0, 65536);
  range('samInfraSliceMemoryMinMb', 1, 65536);
  // Invalid CPUWeight prevents systemd from loading the slice hierarchy.
  range('samInfraSliceCpuWeight', 1, 10000);
  range('samWorkloadSliceCpuWeight', 1, 10000);
  range('dockerMemoryMinMb', 1, 65536);
  optional('heartbeatDockerStatsTimeout', GO_DURATION_RE, 'be a Go duration');
  range('heartbeatWorkspaceMetricsMaxContainers', 0, 128);
  range('heartbeatWorkspaceMetricsMaxOutputBytes', 1024, 1048576);
  optional(
    'role',
    (value) => value === 'workspace' || value === 'deployment',
    "be 'workspace' or 'deployment'"
  );
  optional('environmentId', SAFE_ID_RE, `match ${SAFE_ID_RE}`);
  optional('deploySigningPubKey', SAFE_TOKEN_RE, 'contain only safe token characters');
  optional('deployAcmeEmail', SAFE_EMAIL_RE, 'be a valid email address');
  optional('deployAcmeCa', SAFE_URL_RE, 'be a valid HTTPS URL');
  optional(
    'deployComposeCmd',
    SAFE_DEPLOY_COMPOSE_CMD_RE,
    'be a command plus optional arguments without shell metacharacters'
  );
  for (const name of ['deployHealthTimeout', 'sessionSnapshotOperationTimeout'] as const) {
    optional(name, GO_DURATION_RE, 'be a Go duration using ns/us/ms/s/m/h units');
  }
  for (const name of [
    'sessionSnapshotProgressReportInterval',
    'sessionSnapshotProgressReportTimeout',
    'sessionSnapshotUploadResponseHeaderTimeout',
    'errorReportFlushInterval',
    'errorReportHttpTimeout',
    'errorReportRetryInitial',
    'errorReportRetryMax',
    'errorReportDbBusyTimeout',
    'errorReportRetention',
    'errorReportCollectorTimeout',
  ] as const) {
    optional(name, GO_DURATION_RE, 'be a Go duration');
  }
  for (const name of [
    'errorReportMaxBatchSize',
    'errorReportMaxBatchBytes',
    'errorReportMaxQueueSize',
    'errorReportMaxAttempts',
    'errorReportArtifactMaxBytes',
    'errorReportSpoolMaxBytes',
    'errorReportMaxCollectorDocs',
    'errorReportMaxDocumentBytes',
    'errorReportMaxValueDepth',
    'errorReportMaxValueItems',
    'errorReportMaxStringBytes',
    'errorReportEventLimit',
    'errorReportResponseMaxBytes',
    'errorReportStoredErrorMaxBytes',
    'errorReportCollectorConcurrency',
  ] as const) {
    optional(
      name,
      (value) =>
        NUMERIC_RE.test(value) && Number.isSafeInteger(Number(value)) && Number(value) >= 1,
      'be a positive integer'
    );
  }
  for (const name of ['errorReportDbPath', 'errorReportSpoolDir'] as const) {
    optional(name, isSafeAbsolutePath, 'be a safe absolute path');
  }

  validateTunnelVariables(variables, errors);

  if (errors.length > 0) {
    throw new Error(`Cloud-init variable validation failed:\n${errors.join('\n')}`);
  }
}

function isValidDockerDnsServers(value: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(`[${value}]`);
  } catch {
    return false;
  }

  return Array.isArray(parsed) && parsed.length > 0 && parsed.every(isValidIpv4Address);
}

function isValidIpv4Address(value: unknown): boolean {
  if (typeof value !== 'string') return false;

  const octets = value.split('.');
  return (
    octets.length === 4 &&
    octets.every((octet) => {
      if (!/^\d{1,3}$/.test(octet)) return false;
      const numeric = Number(octet);
      return numeric >= 0 && numeric <= 255;
    })
  );
}
