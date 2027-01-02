import type { GcpDeletionScope } from './gcp-deletion';
import { getGcpInstanceInZone } from './gcp-instance-lookup';
import { hasAmbiguousLabel } from './kv-tags';
import { providerFetch, throwIfProviderRequestAborted } from './provider-fetch';
import { ProviderError, type ProviderRequestContext } from './types';
import { parseProviderJson } from './validation';
import { expectObject, requireString } from './validation-core';
import { validateGcpOperation } from './validation-gcp';
import type { VmRebootStatus, VmRebootTarget } from './vm-reboot';

const NUMERIC_ID = /^[0-9]{1,20}$/;
const ZONE = /^[a-z]+-[a-z]+[0-9]+-[a-z]$/;
const OPERATION_NAME = /^[a-zA-Z0-9_-]+$/;
const UUID =
  /^(?!00000000-0000-0000-0000-000000000000$)[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const OWNERSHIP_KEYS = ['managed', 'installation', 'env', 'node', 'role', 'incarnation'];

function refuse(): never {
  throw new ProviderError(
    'gcp',
    undefined,
    'GCP reboot identity, ownership or operation is unproven; refusing reset',
    { category: 'invalid_config' }
  );
}

function validateTarget(scope: GcpDeletionScope, target: VmRebootTarget): void {
  if (
    target.providerScope !== scope.projectId ||
    !NUMERIC_ID.test(target.id) ||
    !ZONE.test(target.location) ||
    OWNERSHIP_KEYS.some((key) => !target.labels[key] || hasAmbiguousLabel(target.labels, key))
  )
    refuse();
}

function readOperation(value: unknown, instanceId: string, operationName?: string) {
  const root = expectObject(value, 'gcp', 'rebootOperation');
  const op = validateGcpOperation(value, 'rebootOperation', { requireName: true });
  if (
    !OPERATION_NAME.test(op.name) ||
    (operationName && op.name !== operationName) ||
    root.targetId !== instanceId ||
    root.operationType !== 'reset' ||
    !['PENDING', 'RUNNING', 'DONE'].includes(op.status)
  )
    refuse();
  return op;
}

/** Numeric addressing closes the name-replacement race. A provider refusal never falls back. */
export async function requestGcpReboot(
  scope: GcpDeletionScope,
  target: VmRebootTarget,
  requestId: string,
  context?: ProviderRequestContext
) {
  throwIfProviderRequestAborted(context);
  validateTarget(scope, target);
  if (!UUID.test(requestId)) refuse();
  const headers = await scope.authHeaders(context);
  const current = await getGcpInstanceInZone(scope, target.location, target.id, context, true);
  if (
    !current ||
    current.id !== target.id ||
    current.zone?.split('/').pop() !== target.location ||
    current.status !== 'RUNNING' ||
    Object.entries(target.labels).some(
      ([key, value]) =>
        hasAmbiguousLabel(current.labels ?? {}, key) || current.labels?.[key] !== value
    )
  )
    refuse();
  throwIfProviderRequestAborted(context);
  const response = await providerFetch(
    'gcp',
    `${scope.projectUrl}/zones/${target.location}/instances/${target.id}/reset?requestId=${requestId}`,
    { method: 'POST', headers },
    scope.timeoutMs,
    undefined,
    context
  );
  throwIfProviderRequestAborted(context);
  const op = readOperation(await parseProviderJson(response, 'gcp', 'requestVMReboot'), target.id);
  return {
    state: 'accepted' as const,
    ticket: JSON.stringify({
      v: 1,
      project: scope.projectId,
      zone: target.location,
      id: target.id,
      operation: op.name,
    }),
  };
}

export async function getGcpRebootStatus(
  scope: GcpDeletionScope,
  ticket: string,
  context?: ProviderRequestContext
): Promise<VmRebootStatus> {
  throwIfProviderRequestAborted(context);
  let value: unknown;
  try {
    value = JSON.parse(ticket);
  } catch {
    refuse();
  }
  const root = expectObject(value, 'gcp', 'rebootTicket');
  const project = requireString(root, 'project', 'gcp', 'rebootTicket');
  const zone = requireString(root, 'zone', 'gcp', 'rebootTicket');
  const id = requireString(root, 'id', 'gcp', 'rebootTicket');
  const operation = requireString(root, 'operation', 'gcp', 'rebootTicket');
  if (
    root.v !== 1 ||
    project !== scope.projectId ||
    !ZONE.test(zone) ||
    !NUMERIC_ID.test(id) ||
    !OPERATION_NAME.test(operation)
  )
    refuse();
  const headers = await scope.authHeaders(context);
  const response = await providerFetch(
    'gcp',
    `${scope.projectUrl}/zones/${zone}/operations/${operation}`,
    { headers },
    scope.timeoutMs,
    undefined,
    context
  );
  const raw = await parseProviderJson(response, 'gcp', 'getVMRebootStatus');
  const op = readOperation(raw, id, operation);
  if (op.error) {
    const first = op.error.errors?.[0];
    return {
      state: 'failed',
      message: first ? `${first.code}: ${first.message}` : 'GCP reset operation failed',
    };
  }
  if (op.status !== 'DONE') return { state: 'pending' };
  const fields = expectObject(raw, 'gcp', 'getVMRebootStatus');
  const startedAt = requireString(fields, 'startTime', 'gcp', 'getVMRebootStatus');
  if (!Number.isFinite(Date.parse(startedAt))) refuse();
  return { state: 'complete', startedAt };
}
