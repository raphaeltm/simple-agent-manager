import type { VMSize } from '@simple-agent-manager/shared';

import { observedHardware } from './native-vm-config';
import { scalewayTagsToLabels } from './scaleway-tags';
import type {
  LocationMeta,
  ProviderErrorCategory,
  SizeConfig,
  VMInstance,
  VMStatus,
} from './types';
import type { ScalewayServerPayload } from './validation';

/** Categories name recovery actions: stockout -> another offering; quota/rate ->
 * their bounded policy; auth/config -> stop; unknown -> reconcile before replacement.
 * A 503 or generic `transient` type proves neither stockout nor absence of a created VM.
 */
export function classifyScalewayError(
  statusCode: number | undefined,
  providerCode: string | undefined,
  message: string
): ProviderErrorCategory {
  // Explicit refusals win over conflicting free-text capacity hints.
  if (providerCode === 'quota_exceeded') return 'quota_exceeded';
  if (
    providerCode === 'permission_denied' ||
    providerCode === 'denied' ||
    statusCode === 401 ||
    statusCode === 403
  )
    return 'auth_error';
  if (statusCode === 429) return 'rate_limited';

  // Only an explicit stockout on a rejected request authorizes offering fallback.
  // Generic "unavailable" / "transient" can mean an ambiguous POST outcome.
  if (
    (statusCode === 400 || statusCode === 409 || statusCode === 503) &&
    /out[ _-]of[ _-]stock|insufficient capacity|no available (?:server|instance)|no (?:server|instance).*available/i.test(
      message
    )
  ) {
    return 'transient_capacity';
  }
  if (providerCode === 'invalid_request_error' || providerCode === 'not_found') {
    return 'invalid_config';
  }

  return 'unknown';
}

export const SCALEWAY_LOCATIONS = [
  'fr-par-1',
  'fr-par-2',
  'fr-par-3',
  'nl-ams-1',
  'nl-ams-2',
  'nl-ams-3',
  'pl-waw-1',
  'pl-waw-2',
] as const;

export const SCALEWAY_LOCATION_META: Record<string, LocationMeta> = {
  'fr-par-1': { name: 'Paris 1', country: 'FR' },
  'fr-par-2': { name: 'Paris 2', country: 'FR' },
  'fr-par-3': { name: 'Paris 3', country: 'FR' },
  'nl-ams-1': { name: 'Amsterdam 1', country: 'NL' },
  'nl-ams-2': { name: 'Amsterdam 2', country: 'NL' },
  'nl-ams-3': { name: 'Amsterdam 3', country: 'NL' },
  'pl-waw-1': { name: 'Warsaw 1', country: 'PL' },
  'pl-waw-2': { name: 'Warsaw 2', country: 'PL' },
};

export const SCALEWAY_SIZE_CONFIGS: Record<VMSize, SizeConfig> = {
  small: {
    type: 'DEV1-M',
    price: '~€0.024/hr',
    vcpu: 3,
    ramGb: 4,
    storageGb: 40,
  },
  medium: {
    type: 'DEV1-XL',
    price: '~€0.048/hr',
    vcpu: 4,
    ramGb: 12,
    storageGb: 120,
  },
  large: {
    type: 'GP1-S',
    price: '~€0.084/hr',
    vcpu: 8,
    ramGb: 32,
    storageGb: 600,
  },
};

export function mapScalewayServer(server: ScalewayServerPayload): VMInstance {
  // Extract IP: prefer public_ip, then first public_ips entry
  const [firstPublicIp] = server.public_ips;
  const ip = server.public_ip?.address || firstPublicIp?.address || '';

  return {
    id: server.id,
    name: server.name,
    ip,
    status: mapStatus(server.state),
    serverType: server.commercial_type,
    observedHardware: observedHardware({
      serverType: server.commercial_type,
      unknownResourcesReason: 'Scaleway server response does not include resource fields',
    }),
    createdAt: server.creation_date,
    labels: scalewayTagsToLabels(server.tags || []),
  };
}

function mapStatus(scalewayState: string): VMStatus {
  switch (scalewayState) {
    case 'running':
      return 'running';
    case 'stopped':
      return 'off';
    case 'stopping':
      return 'stopping';
    case 'starting':
      return 'starting';
    case 'locked':
    default:
      return 'initializing';
  }
}
