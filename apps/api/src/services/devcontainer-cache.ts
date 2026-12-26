/**
 * The devcontainer build cache: one `docker save` archive per project, repository, devcontainer
 * config and CPU architecture, stored in R2.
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
  type DevcontainerCacheSettingName,
} from './admin-settings-devcontainer-cache-definitions';
import { resolveAdminSetting } from './admin-settings-resolution';
import { resolveR2ObjectUrlSigner } from './r2-s3-client';

/** `infra/resources/storage.ts` expires objects under this prefix. */
export const DEVCONTAINER_CACHE_R2_PREFIX = 'devcontainer-cache/';

export const DEVCONTAINER_CACHE_ARCHITECTURES = ['amd64', 'arm64'] as const;
export type DevcontainerCacheArchitecture = (typeof DEVCONTAINER_CACHE_ARCHITECTURES)[number];

const BYTES_PER_MB = 1024 * 1024;

/** What a cached image belongs to. Every field comes from the database, never from the caller. */
export interface DevcontainerCacheScope {
  projectId: string;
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

export function isDevcontainerCacheEnabled(env: Pick<Env, 'DEVCONTAINER_CACHE_ENABLED'>): boolean {
  return env.DEVCONTAINER_CACHE_ENABLED === 'true';
}

/**
 * The one object a scope may use. Repository and config name are hashed as a JSON pair, so no two
 * scopes share a key and no value can add a path segment.
 */
export async function devcontainerCacheKey(
  scope: DevcontainerCacheScope,
  architecture: DevcontainerCacheArchitecture
): Promise<string> {
  const identity = JSON.stringify([scope.repository, scope.devcontainerConfigName ?? '']);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  const hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  return `${DEVCONTAINER_CACHE_R2_PREFIX}${scope.projectId}/${hash}/${architecture}.tar`;
}

/** Null when the cache is off, or when nothing can sign a URL that goes straight to the store. */
function cacheUrlSigner(env: Env): ObjectUrlSigner | null {
  if (!isDevcontainerCacheEnabled(env)) return null;
  const signer = resolveR2ObjectUrlSigner(env);
  // A self-hosted box's own upload route would carry gigabytes through SAM.
  return signer?.kind === 'presign' ? signer : null;
}

async function setting(
  env: Env,
  name: DevcontainerCacheSettingName,
  fallback: number
): Promise<number> {
  try {
    const value = await resolveAdminSetting(env, name);
    return typeof value === 'number' ? value : fallback;
  } catch (error) {
    // The cache only saves time: an unreadable setting must not fail the request.
    log.warn('devcontainer_cache.setting_unavailable', {
      name,
      error: error instanceof Error ? error.message : String(error),
    });
    return fallback;
  }
}

async function maxArchiveBytes(env: Env, signer: ObjectUrlSigner): Promise<number> {
  const configured =
    (await setting(
      env,
      'devcontainerCache.maxArchiveMb',
      DEFAULT_DEVCONTAINER_CACHE_MAX_ARCHIVE_MB
    )) * BYTES_PER_MB;
  return Math.min(configured, signer.maxPutBytes ?? configured);
}

async function urlLifetimeSeconds(env: Env): Promise<number> {
  return (
    (await setting(env, 'devcontainerCache.urlMinutes', DEFAULT_DEVCONTAINER_CACHE_URL_MINUTES)) *
    60
  );
}

export async function createDevcontainerCacheDownload(
  env: Env,
  scope: DevcontainerCacheScope,
  architecture: DevcontainerCacheArchitecture
): Promise<DevcontainerCacheDownload> {
  const signer = cacheUrlSigner(env);
  if (!signer) return { enabled: false };

  const key = await devcontainerCacheKey(scope, architecture);
  const stored = await env.R2.head(key);
  if (!stored || stored.size > (await maxArchiveBytes(env, signer))) {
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
  const signer = cacheUrlSigner(env);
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
