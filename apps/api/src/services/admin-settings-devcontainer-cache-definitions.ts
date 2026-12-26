import { type AdminSettingDefinition, integerDefinition } from './admin-setting-definitions';

export const DEFAULT_DEVCONTAINER_CACHE_MAX_ARCHIVE_MB = 4096;
/** R2 accepts a single PUT of just under 5 GiB. */
const MAX_DEVCONTAINER_CACHE_ARCHIVE_MB = 5000;

export const DEFAULT_DEVCONTAINER_CACHE_URL_MINUTES = 15;
const MAX_DEVCONTAINER_CACHE_URL_MINUTES = 60;

export type DevcontainerCacheSettingName =
  'devcontainerCache.maxArchiveMb' | 'devcontainerCache.urlMinutes';

export const DEVCONTAINER_CACHE_SETTINGS: readonly AdminSettingDefinition[] = [
  integerDefinition(
    'devcontainerCache.maxArchiveMb',
    DEFAULT_DEVCONTAINER_CACHE_MAX_ARCHIVE_MB,
    'Operations',
    'Largest devcontainer build cache, in megabytes, that a node may store for one project, repository, config and CPU type. A larger image is built without a cache.',
    { min: 1, max: MAX_DEVCONTAINER_CACHE_ARCHIVE_MB }
  ),
  integerDefinition(
    'devcontainerCache.urlMinutes',
    DEFAULT_DEVCONTAINER_CACHE_URL_MINUTES,
    'Operations',
    'Minutes a node has to start downloading or uploading a devcontainer build cache after it asks for the link.',
    { min: 1, max: MAX_DEVCONTAINER_CACHE_URL_MINUTES }
  ),
];
