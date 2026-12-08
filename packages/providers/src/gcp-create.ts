/** GCP insert and reconcile-first completion, shared by every GcpProvider create. */
import { pollGcpOperation } from './gcp-api';
import type { GcpDeletionScope } from './gcp-deletion';
import { ensureGcpFirewallRules } from './gcp-firewall';
import { getGcpInstanceInZone } from './gcp-instance-lookup';
import {
  SAM_APP_INGRESS_LABEL_KEY,
  SAM_APP_INGRESS_TUNNEL,
  SAM_DEPLOYMENT_APP_ROUTE_NETWORK_TAG,
  SAM_NETWORK_TAG,
} from './gcp-metadata';
import { gcpBootDisk, gcpInstanceToObservedVM } from './gcp-native-instance';
import { hasAmbiguousLabel } from './kv-tags';
import type { ResolvedNativeVMConfig } from './native-vm-config';
import {
  providerFetch,
  rethrowIfProviderRequestAborted,
  throwIfProviderRequestAborted,
} from './provider-fetch';
import {
  ProviderError,
  type ProviderRequestContext,
  type VMConfig,
  type VMInstance,
} from './types';
import { parseProviderJson } from './validation';
import { validateGcpOperation } from './validation-gcp';

export async function createGcpVm(
  scope: GcpDeletionScope,
  config: VMConfig,
  nativeConfig: ResolvedNativeVMConfig,
  dispatch: { sent: boolean },
  firewall: Parameters<typeof ensureGcpFirewallRules>[1],
  boot: { sourceImage: string; sizeGb: number },
  context?: ProviderRequestContext
): Promise<VMInstance> {
  const zone = nativeConfig.location;
  const headers = await scope.authHeaders(context);

  // Ensure firewall rules exist before creating VM
  await ensureGcpFirewallRules(
    scope,
    {
      agentSourceRanges: firewall.agentSourceRanges,
      agentPorts: firewall.agentPorts,
      appRouteSourceRanges: firewall.appRouteSourceRanges,
      appRoutePorts: firewall.appRoutePorts,
    },
    context
  );
  throwIfProviderRequestAborted(context);

  const networkTags = [SAM_NETWORK_TAG];
  if (
    nativeConfig.labels.role === 'deployment' &&
    nativeConfig.labels[SAM_APP_INGRESS_LABEL_KEY] !== SAM_APP_INGRESS_TUNNEL
  ) {
    networkTags.push(SAM_DEPLOYMENT_APP_ROUTE_NETWORK_TAG);
  }

  const body = {
    name: config.name,
    machineType: `zones/${zone}/machineTypes/${nativeConfig.instanceType}`,
    labels: {
      'sam-managed': 'true',
      ...nativeConfig.labels,
    },
    tags: {
      items: networkTags,
    },
    disks: [
      gcpBootDisk(
        zone,
        nativeConfig.instanceType,
        boot.sourceImage,
        // Resolution always sets bootDiskSizeGb (the default above is a function that returns
        // a number); the fallback only narrows the optional type.
        boot.sizeGb
      ),
    ],
    networkInterfaces: [
      {
        network: 'global/networks/default',
        accessConfigs: [
          {
            type: 'ONE_TO_ONE_NAT',
            name: 'External NAT',
          },
        ],
      },
    ],
    serviceAccounts: [],
    metadata: {
      items: [
        {
          key: 'user-data',
          value: nativeConfig.userData,
        },
      ],
    },
  };

  const url = `${scope.projectUrl}/zones/${zone}/instances`;
  dispatch.sent = true;
  const res = await providerFetch(
    'gcp',
    url,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    },
    scope.timeoutMs,
    undefined,
    context
  );
  throwIfProviderRequestAborted(context);

  const op = validateGcpOperation(await parseProviderJson(res, 'gcp', 'createVM'), 'createVM', {
    requireName: true,
  });
  throwIfProviderRequestAborted(context);
  try {
    await pollGcpOperation(
      scope,
      `${scope.projectUrl}/zones/${zone}/operations/${op.name}`,
      { validationContext: 'pollOperation', timeoutSubject: 'GCP operation' },
      context
    );
  } catch (error) {
    rethrowIfProviderRequestAborted(error, context);
    // An accepted insert can boot even when its operation response is lost. Reconcile this
    // unique name in this zone before returning the uncertainty; never issue a second POST.
    let recovered;
    try {
      recovered = await getGcpInstanceInZone(scope, zone, config.name, context);
    } catch (lookupError) {
      rethrowIfProviderRequestAborted(lookupError, context);
      // An inconclusive recovery must preserve the original operation error/category. Losing
      // the stockout/quota evidence here would prevent the caller's correct recovery action.
      throw error;
    }
    if (
      recovered?.name !== config.name ||
      recovered.zone?.split('/').pop() !== zone ||
      recovered.machineType.split('/').pop() !== nativeConfig.instanceType ||
      !Object.entries(body.labels).every(
        ([key, value]) =>
          !hasAmbiguousLabel(recovered.labels ?? {}, key) && recovered.labels?.[key] === value
      )
    )
      throw error;
    return await gcpInstanceToObservedVM(scope, recovered, context);
  }

  // Read the created instance from the zone it was created in, never by name project-wide.
  const created = await getGcpInstanceInZone(scope, zone, config.name, context);
  const instance = created ? await gcpInstanceToObservedVM(scope, created, context) : null;
  if (!instance) {
    throw new ProviderError(
      'gcp',
      undefined,
      `VM ${config.name} created but not found after polling`
    );
  }
  return instance;
}
