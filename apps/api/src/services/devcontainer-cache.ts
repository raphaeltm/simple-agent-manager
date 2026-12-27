/**
 * The devcontainer build cache: one `docker save` archive per project, workspace owner, repository,
 * devcontainer config and CPU architecture, stored in R2.
 *
 * The VM agent (`packages/vm-agent/internal/cache`) moves the bytes itself through short-lived
 * presigned URLs, so they never pass through the Worker. It never names an object: the key comes
 * from the workspace's own row.
 */
import type { ObjectUrlSigner } from '@simple-agent-manager/app-deployment';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { errors } from '../middleware/error';
import {
  DEFAULT_DEVCONTAINER_CACHE_MAX_ARCHIVE_MB,
  DEFAULT_DEVCONTAINER_CACHE_URL_MINUTES,
} from './admin-settings-devcontainer-cache-definitions';
import { resolveAdminSetting } from './admin-settings-resolution';
import { sha256Hex } from './credential-limit-events/values';
import { deleteR2ObjectsUnderPrefix, type R2PrefixCleanupStats } from './r2-prefix-cleanup';
import { resolveR2ObjectUrlSigner } from './r2-s3-client';

/** `infra/resources/storage.ts` expires objects under this prefix. */
export const DEVCONTAINER_CACHE_R2_PREFIX = 'devcontainer-cache/';

export const DEVCONTAINER_CACHE_ARCHITECTURES = ['amd64', 'arm64'] as const;
export type DevcontainerCacheArchitecture = (typeof DEVCONTAINER_CACHE_ARCHITECTURES)[number];

const BYTES_PER_MB = 1024 * 1024;

/** What a cached image belongs to. Every field comes from the database, never from the caller. */
export interface DevcontainerCacheScope {
  projectId: string;
  /** The workspace's owner. One person's workspaces never start from an image another's stored. */
  userId: string;
  repository: string;
  devcontainerConfigName: string | null;
}

export type DevcontainerCacheDownload =
  | { enabled: false }
  | {
      enabled: true;
      /** Null when nothing is stored yet, or what is stored is larger than the current limit. */
      download: { url: string; etag: string; sizeBytes: number } | null;
    };

export type DevcontainerCacheUpload = { enabled: false } | { enabled: true; uploadUrl: string };

function projectPrefix(projectId: string): string {
  return `${DEVCONTAINER_CACHE_R2_PREFIX}${projectId}/`;
}

/**
 * The one object a scope may use. Its owner, repository and config name are hashed as a JSON list,
 * so no two scopes share a key and no value can add a path segment.
 */
export async function devcontainerCacheKey(
  scope: DevcontainerCacheScope,
  architecture: DevcontainerCacheArchitecture
): Promise<string> {
  const hash = await sha256Hex(
    JSON.stringify([scope.userId, scope.repository, scope.devcontainerConfigName ?? ''])
  );
  return `${projectPrefix(scope.projectId)}${hash}/${architecture}.tar`;
}

/** The admin setting, or `DEVCONTAINER_CACHE_ENABLED` while nobody has changed it. */
export async function isDevcontainerCacheEnabled(env: Env): Promise<boolean> {
  return (await resolveAdminSetting(env, 'devcontainerCache.enabled')) === true;
}

/** Null when the cache is off, or when nothing can sign a URL that goes straight to the store. */
async function cacheUrlSigner(env: Env): Promise<ObjectUrlSigner | null> {
  if (!(await isDevcontainerCacheEnabled(env))) return unavailable('turned_off');
  const signer = resolveR2ObjectUrlSigner(env);
  if (!signer) return unavailable('r2_links_not_configured');
  // A self-hosted box's own upload route would carry gigabytes through SAM.
  return signer.kind === 'presign' ? signer : unavailable('links_do_not_go_to_the_store');
}

function unavailable(reason: string): null {
  log.info('devcontainer_cache.unavailable', { reason });
  return null;
}

async function numberSetting(
  env: Env,
  name: 'devcontainerCache.maxArchiveMb' | 'devcontainerCache.urlMinutes',
  fallback: number
): Promise<number> {
  const value = await resolveAdminSetting(env, name);
  return typeof value === 'number' ? value : fallback;
}

async function maxArchiveBytes(env: Env, signer: ObjectUrlSigner): Promise<number> {
  const configured =
    (await numberSetting(
      env,
      'devcontainerCache.maxArchiveMb',
      DEFAULT_DEVCONTAINER_CACHE_MAX_ARCHIVE_MB
    )) * BYTES_PER_MB;
  return Math.min(configured, signer.maxPutBytes ?? configured);
}

async function urlLifetimeSeconds(env: Env): Promise<number> {
  return (
    (await numberSetting(
      env,
      'devcontainerCache.urlMinutes',
      DEFAULT_DEVCONTAINER_CACHE_URL_MINUTES
    )) * 60
  );
}

export async function createDevcontainerCacheDownload(
  env: Env,
  scope: DevcontainerCacheScope,
  architecture: DevcontainerCacheArchitecture
): Promise<DevcontainerCacheDownload> {
  const signer = await cacheUrlSigner(env);
  if (!signer) return { enabled: false };

  const key = await devcontainerCacheKey(scope, architecture);
  const stored = await env.R2.head(key);
  if (!stored) return { enabled: true, download: null };
  const maxBytes = await maxArchiveBytes(env, signer);
  if (stored.size > maxBytes) {
    log.info('devcontainer_cache.stored_image_over_limit', { sizeBytes: stored.size, maxBytes });
    return { enabled: true, download: null };
  }
  return {
    enabled: true,
    download: {
      url: await signer.getUrl(key, { expiresIn: await urlLifetimeSeconds(env) }),
      etag: stored.httpEtag,
      sizeBytes: stored.size,
    },
  };
}

export async function createDevcontainerCacheUpload(
  env: Env,
  scope: DevcontainerCacheScope,
  architecture: DevcontainerCacheArchitecture,
  sizeBytes: number
): Promise<DevcontainerCacheUpload> {
  const signer = await cacheUrlSigner(env);
  if (!signer) return { enabled: false };

  const maxBytes = await maxArchiveBytes(env, signer);
  if (sizeBytes > maxBytes) {
    throw errors.badRequest(
      `Devcontainer cache of ${sizeBytes} bytes is larger than the limit of ${maxBytes} bytes`
    );
  }
  return {
    enabled: true,
    uploadUrl: await signer.putUrl(await devcontainerCacheKey(scope, architecture), {
      expiresIn: await urlLifetimeSeconds(env),
      contentLength: sizeBytes,
    }),
  };
}

/** Delete every image kept for a project. Used when the project is deleted. */
export async function deleteProjectDevcontainerCache(
  r2: R2Bucket,
  projectId: string,
  batchSize: number
): Promise<R2PrefixCleanupStats> {
  return deleteR2ObjectsUnderPrefix(
    r2,
    projectPrefix(projectId),
    batchSize,
    'project devcontainer cache'
  );
}
