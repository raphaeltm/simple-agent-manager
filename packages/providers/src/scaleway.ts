import { resolveScalewayImageId } from './scaleway-image';
import type { CredentialProvider, VMSize } from '@simple-agent-manager/shared';
import { DEFAULT_SCALEWAY_IMAGE_NAME, DEFAULT_SCALEWAY_ZONE } from '@simple-agent-manager/shared';

import { ScalewayCreateCleanup } from './scaleway-create-cleanup';
import {
  classifyScalewayError,
  SCALEWAY_LOCATIONS,
  SCALEWAY_LOCATION_META,
  SCALEWAY_SIZE_CONFIGS,
  mapScalewayServer,
} from './scaleway-metadata';
export {
  classifyScalewayError,
  SCALEWAY_LOCATIONS,
  SCALEWAY_SIZE_CONFIGS,
} from './scaleway-metadata';
import { getProviderCatalogOfferings } from './instance-offerings';
import {
  assertIncludedBootDiskCapacity,
  resolveVMConfigWithLegacySizeAdapter,
} from './native-vm-config';
import {
  providerFetch,
  rethrowIfProviderRequestAborted,
  throwIfProviderRequestAborted,
} from './provider-fetch';
import { labelsToScalewayTags } from './scaleway-tags';
import { SCALEWAY_VOLUME_CAPABILITIES, ScalewayVolumeClient } from './scaleway-volumes';
import type {
  Provider,
  ProviderOfferingListOptions,
  ProviderRequestContext,
  LocationMeta,
  SizeConfig,
  VMConfig,
  VMInstance,
  VolumeAttachmentConfig,
  VolumeCapabilities,
  VolumeConfig,
  VolumeDetachConfig,
  VolumeInstance,
  VolumeListConfig,
  VolumeLookupConfig,
  VolumeResizeConfig,
} from './types';
import { ProviderError } from './types';
import {
  parseProviderJson,
  type ScalewayServerPayload,
  validateScalewayServerResponse,
  validateScalewayServersResponse,
} from './validation';

const SCALEWAY_INSTANCE_API_URL = 'https://api.scaleway.com/instance/v1/zones';

export class ScalewayProvider implements Provider {
  readonly name = 'scaleway';
  readonly locations: readonly string[] = SCALEWAY_LOCATIONS;
  readonly locationMetadata: Readonly<Record<string, LocationMeta>> = SCALEWAY_LOCATION_META;
  readonly sizes: Readonly<Record<VMSize, SizeConfig>> = SCALEWAY_SIZE_CONFIGS;
  readonly volumeCapabilities: VolumeCapabilities = SCALEWAY_VOLUME_CAPABILITIES;
  readonly defaultLocation: string;

  private readonly secretKey: string;
  private readonly projectId: string;
  private readonly zone: string;
  private readonly imageName: string;
  private readonly createCleanup = new ScalewayCreateCleanup((zone, id, context) =>
    this.cleanupKnownServer(zone, id, context)
  );
  private readonly volumeClient: ScalewayVolumeClient;

  constructor(secretKey: string, projectId: string, zone?: string, imageName?: string) {
    this.secretKey = secretKey;
    this.projectId = projectId;
    this.zone = zone || DEFAULT_SCALEWAY_ZONE;
    this.defaultLocation = this.zone;
    this.imageName = imageName || DEFAULT_SCALEWAY_IMAGE_NAME;
    this.volumeClient = new ScalewayVolumeClient(this.secretKey, this.projectId, (err) =>
      this.mapProviderError(err)
    );
  }

  /**
   * Three-step VM creation:
   * 1. POST /servers — creates server in stopped state
   * 2. PATCH /servers/:id/user_data/cloud-init — sets cloud-init (text/plain)
   * 3. POST /servers/:id/action — powers on the server
   *
   * Note: Scaleway allocates IPs only after boot, so the returned VMInstance
   * will have an empty `ip` field. The caller (provisionNode) handles this via
   * fail-fast guard + heartbeat IP backfill.
   */
  async createVM(config: VMConfig, context?: ProviderRequestContext): Promise<VMInstance> {
    throwIfProviderRequestAborted(context);
    const nativeConfig = resolveVMConfigWithLegacySizeAdapter(config, {
      providerName: this.name,
      defaultLocation: this.zone,
      legacySizes: this.sizes,
      defaultImage: this.imageName,
    });
    assertIncludedBootDiskCapacity(this.name, nativeConfig);

    // Resolve image UUID by name for the target zone
    const imageId = await resolveScalewayImageId(
      this.secretKey,
      this.imageName,
      nativeConfig.location,
      nativeConfig.image,
      nativeConfig.architecture,
      context
    );

    // Convert labels to tags: ["key=value", ...]
    const tags = labelsToScalewayTags(nativeConfig.labels);

    // Step 1: Create server (stopped)
    const createResponse = await providerFetch(
      this.name,
      `${SCALEWAY_INSTANCE_API_URL}/${nativeConfig.location}/servers`,
      {
        method: 'POST',
        headers: {
          'X-Auth-Token': this.secretKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: nativeConfig.name,
          commercial_type: nativeConfig.instanceType,
          image: imageId,
          project: this.projectId,
          dynamic_ip_required: true,
          tags,
        }),
      },
      undefined,
      undefined,
      context
    );
    throwIfProviderRequestAborted(context);

    const createData = validateScalewayServerResponse(
      await parseProviderJson(createResponse, this.name, 'createVM.createServer'),
      'createVM.createServer'
    );
    throwIfProviderRequestAborted(context);
    const serverId = createData.server.id;

    try {
      // Step 2: Set cloud-init user data
      await providerFetch(
        this.name,
        `${SCALEWAY_INSTANCE_API_URL}/${nativeConfig.location}/servers/${serverId}/user_data/cloud-init`,
        {
          method: 'PATCH',
          headers: {
            'X-Auth-Token': this.secretKey,
            'Content-Type': 'text/plain',
          },
          body: nativeConfig.userData,
        },
        undefined,
        undefined,
        context
      );
      throwIfProviderRequestAborted(context);
    } catch (err) {
      rethrowIfProviderRequestAborted(err, context);
      throw await this.createCleanup.withCreatedServerCleanupContext(
        err,
        nativeConfig.location,
        serverId,
        'cloud-init-upload',
        context
      );
    }

    try {
      // Step 3: Power on
      await this.performAction(nativeConfig.location, serverId, 'poweron', context);
    } catch (err) {
      rethrowIfProviderRequestAborted(err, context);
      throw await this.createCleanup.withCreatedServerCleanupContext(
        err,
        nativeConfig.location,
        serverId,
        'poweron',
        context
      );
    }

    // Return immediately — IP will be empty at this point.
    // Scaleway allocates IPs asynchronously after boot.
    // The heartbeat IP backfill in the nodes route will capture the IP
    // when the VM agent sends its first heartbeat.
    return mapScalewayServer(createData.server);
  }

  async deleteVM(id: string, context?: ProviderRequestContext): Promise<void> {
    throwIfProviderRequestAborted(context);
    const server = await this.findServerInAnyZone(id, context);
    if (!server) return;

    await this.cleanupKnownServer(server.zone, id, context);
  }

  private async cleanupKnownServer(
    zone: string,
    serverId: string,
    context?: ProviderRequestContext
  ): Promise<void> {
    throwIfProviderRequestAborted(context);
    try {
      // Scaleway cannot delete running servers — try terminate action first
      // which handles poweroff + delete in one step
      await this.performAction(zone, serverId, 'terminate', context);
    } catch (err) {
      rethrowIfProviderRequestAborted(err, context);
      if (err instanceof ProviderError && err.statusCode === 404) {
        return; // Idempotent: already deleted
      }
      // If terminate fails (e.g., server already stopped), try direct DELETE
      if (err instanceof ProviderError && err.statusCode === 400) {
        try {
          await providerFetch(
            this.name,
            `${SCALEWAY_INSTANCE_API_URL}/${zone}/servers/${serverId}`,
            {
              method: 'DELETE',
              headers: { 'X-Auth-Token': this.secretKey },
            },
            undefined,
            undefined,
            context
          );
          throwIfProviderRequestAborted(context);
        } catch (deleteErr) {
          rethrowIfProviderRequestAborted(deleteErr, context);
          if (deleteErr instanceof ProviderError && deleteErr.statusCode === 404) {
            return; // Idempotent
          }
          throw deleteErr;
        }
        return;
      }
      throw err;
    }
  }

  async getVM(id: string, context?: ProviderRequestContext): Promise<VMInstance | null> {
    throwIfProviderRequestAborted(context);
    const server = await this.findServerInAnyZone(id, context);
    return server ? mapScalewayServer(server.payload) : null;
  }

  async listVMs(
    labels?: Record<string, string>,
    context?: ProviderRequestContext
  ): Promise<VMInstance[]> {
    throwIfProviderRequestAborted(context);
    const params = new URLSearchParams();
    if (labels) {
      // Scaleway filters by individual tags — use the first label as primary filter
      const tags = labelsToScalewayTags(labels);
      for (const tag of tags) {
        params.append('tags', tag);
      }
    }

    const vms: VMInstance[] = [];
    for (const zone of this.scalewayZones()) {
      throwIfProviderRequestAborted(context);
      const queryString = params.toString();
      const url = queryString
        ? `${SCALEWAY_INSTANCE_API_URL}/${zone}/servers?${queryString}`
        : `${SCALEWAY_INSTANCE_API_URL}/${zone}/servers`;

      try {
        const response = await providerFetch(
          this.name,
          url,
          { headers: { 'X-Auth-Token': this.secretKey } },
          undefined,
          undefined,
          context
        );
        throwIfProviderRequestAborted(context);

        const data = validateScalewayServersResponse(
          await parseProviderJson(response, this.name, `listVMs.${zone}`),
          `listVMs.${zone}`
        );
        throwIfProviderRequestAborted(context);
        vms.push(...data.servers.map((server) => mapScalewayServer(server)));
      } catch (err) {
        rethrowIfProviderRequestAborted(err, context);
        if (err instanceof ProviderError && err.statusCode === 404) continue;
        throw err;
      }
    }
    return vms;
  }

  async powerOff(id: string, context?: ProviderRequestContext): Promise<void> {
    throwIfProviderRequestAborted(context);
    const server = await this.findServerInAnyZone(id, context);
    if (!server) {
      throw new ProviderError(this.name, 404, `Scaleway server ${id} not found`);
    }
    await this.performAction(server.zone, id, 'poweroff', context);
  }

  async powerOn(id: string, context?: ProviderRequestContext): Promise<void> {
    throwIfProviderRequestAborted(context);
    const server = await this.findServerInAnyZone(id, context);
    if (!server) {
      throw new ProviderError(this.name, 404, `Scaleway server ${id} not found`);
    }
    await this.performAction(server.zone, id, 'poweron', context);
  }

  async validateToken(context?: ProviderRequestContext): Promise<boolean> {
    throwIfProviderRequestAborted(context);
    // Validate by listing servers scoped to the user's project.
    // The Account API v3 requires organization_id which we don't collect,
    // so we use the Instance API instead — this also validates that the
    // credentials work for the API we actually need.
    await providerFetch(
      this.name,
      `${SCALEWAY_INSTANCE_API_URL}/${this.zone}/servers?per_page=1&project=${this.projectId}`,
      {
        headers: { 'X-Auth-Token': this.secretKey },
      },
      undefined,
      undefined,
      context
    );
    throwIfProviderRequestAborted(context);
    return true;
  }

  async listInstanceOfferings(
    _options?: ProviderOfferingListOptions,
    context?: ProviderRequestContext
  ) {
    throwIfProviderRequestAborted(context);
    return getProviderCatalogOfferings(
      this.name as CredentialProvider,
      this.locations,
      this.locationMetadata
    );
  }

  async createVolume(
    config: VolumeConfig,
    context?: ProviderRequestContext
  ): Promise<VolumeInstance> {
    return this.volumeClient.createVolume(config, context);
  }

  async attachVolume(
    config: VolumeAttachmentConfig,
    context?: ProviderRequestContext
  ): Promise<VolumeInstance> {
    return this.volumeClient.attachVolume(config, context);
  }

  async detachVolume(
    config: VolumeDetachConfig,
    context?: ProviderRequestContext
  ): Promise<VolumeInstance | null> {
    return this.volumeClient.detachVolume(config, context);
  }

  async resizeVolume(
    config: VolumeResizeConfig,
    context?: ProviderRequestContext
  ): Promise<VolumeInstance> {
    return this.volumeClient.resizeVolume(config, context);
  }

  async deleteVolume(config: VolumeLookupConfig, context?: ProviderRequestContext): Promise<void> {
    await this.volumeClient.deleteVolume(config, context);
  }

  async getVolume(
    config: VolumeLookupConfig,
    context?: ProviderRequestContext
  ): Promise<VolumeInstance | null> {
    return this.volumeClient.getVolume(config, context);
  }

  async listVolumes(
    config: VolumeListConfig,
    context?: ProviderRequestContext
  ): Promise<VolumeInstance[]> {
    return this.volumeClient.listVolumes(config, context);
  }

  private async performAction(
    zone: string,
    serverId: string,
    action: string,
    context?: ProviderRequestContext
  ): Promise<void> {
    throwIfProviderRequestAborted(context);
    await providerFetch(
      this.name,
      `${SCALEWAY_INSTANCE_API_URL}/${zone}/servers/${serverId}/action`,
      {
        method: 'POST',
        headers: {
          'X-Auth-Token': this.secretKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action }),
      },
      undefined,
      undefined,
      context
    );
    throwIfProviderRequestAborted(context);
  }

  private async findServerInAnyZone(
    id: string,
    context?: ProviderRequestContext
  ): Promise<{ zone: string; payload: ScalewayServerPayload } | null> {
    for (const zone of this.scalewayZones()) {
      throwIfProviderRequestAborted(context);
      try {
        const response = await providerFetch(
          this.name,
          `${SCALEWAY_INSTANCE_API_URL}/${zone}/servers/${id}`,
          {
            headers: { 'X-Auth-Token': this.secretKey },
          },
          undefined,
          undefined,
          context
        );
        throwIfProviderRequestAborted(context);

        const data = validateScalewayServerResponse(
          await parseProviderJson(response, this.name, `findServerInAnyZone.${zone}`),
          `findServerInAnyZone.${zone}`
        );
        throwIfProviderRequestAborted(context);
        return { zone, payload: data.server };
      } catch (err) {
        rethrowIfProviderRequestAborted(err, context);
        if (err instanceof ProviderError && err.statusCode === 404) continue;
        throw err;
      }
    }
    return null;
  }

  private scalewayZones(): readonly string[] {
    return [this.zone, ...SCALEWAY_LOCATIONS.filter((zone) => zone !== this.zone)];
  }

  private mapProviderError(err: unknown): unknown {
    if (!(err instanceof ProviderError)) return err;
    return new ProviderError(this.name, err.statusCode, err.message, {
      cause: err,
      providerCode: err.providerCode,
      category: classifyScalewayError(err.statusCode, err.providerCode, err.message),
    });
  }
}
