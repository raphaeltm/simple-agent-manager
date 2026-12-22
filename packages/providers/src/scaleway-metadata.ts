import type { VMSize } from '@simple-agent-manager/shared';
import { observedHardware } from './native-vm-config';
import type {
  LocationMeta,
  SizeConfig,
  ProviderErrorCategory,
  VMInstance,
  VMStatus,
} from './types';
import type { ScalewayServerPayload } from './validation';
import { scalewayTagsToLabels } from './scaleway-tags';

/**
 * Classify a Scaleway API error into a normalized ProviderErrorCategory.
 *
 * Scaleway error responses use `{ message, type }` where `type` is the structured signal.
 * The `providerCode` in ProviderError corresponds to the `type` field.
 *
 * Scaleway error types (from API docs):
 * - transient → transient_capacity (503 with transient type)
 * - not_found → invalid_config
 * - invalid_request_error → invalid_config
 * - quota_exceeded → quota_exceeded
 * - permission_denied → auth_error
 * - denied → auth_error
 *
 * HTTP status heuristics:
 * - 503 without recognized type → transient_capacity
 * - 429 → rate_limited
 * - 401/403 → auth_error
 */
export function classifyScalewayError(
  statusCode: number | undefined,
  providerCode: string | undefined,
  message: string
): ProviderErrorCategory {
  if (providerCode) {
    switch (providerCode) {
      case 'transient':
        return 'transient_capacity';
      case 'quota_exceeded':
        return 'quota_exceeded';
      case 'invalid_request_error':
      case 'not_found':
        return 'invalid_config';
      case 'permission_denied':
      case 'denied':
        return 'auth_error';
    }
  }

  if (statusCode === 401 || statusCode === 403) return 'auth_error';
  if (statusCode === 429) return 'rate_limited';
  if (statusCode === 503) return 'transient_capacity';

  // Message-based fallback for capacity-related errors
  if (statusCode === 400 || statusCode === 409) {
    if (/insufficient capacity|no available|resource.*unavailable/i.test(message)) {
      return 'transient_capacity';
    }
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
