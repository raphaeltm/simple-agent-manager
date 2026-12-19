// The installation service's Worker script shape, shared by the first upload
// (provision.ts) and the service's own later updates (self-update.ts) so both
// declare the same module, compatibility date and Durable Object bindings.

export const SERVICE_MAIN_MODULE = 'worker.js';
export const SERVICE_COMPATIBILITY_DATE = '2026-10-01';
/**
 * The service's Durable Object classes, created once by provision.ts's `v1` migration.
 * Self-update uploads no migrations: a bundle that changes this set must add a
 * migration tag to both uploads (service-bundle.test.ts pins the exports).
 */
export const SERVICE_DURABLE_OBJECT_CLASSES = ['MaintenanceCoordinator', 'InstallationBuilder'];
export const SERVICE_DURABLE_OBJECT_BINDINGS = [
  { type: 'durable_object_namespace', name: 'MAINTENANCE', class_name: 'MaintenanceCoordinator' },
  { type: 'durable_object_namespace', name: 'BUILDER', class_name: 'InstallationBuilder' },
];
/** The private bucket the builder and service share (full installations only). */
export function serviceArtifactsBinding(bucket: string) {
  return { type: 'r2_bucket', name: 'BUILDER_ARTIFACTS', bucket_name: bucket };
}
/**
 * Workers Logs for the service, on every upload: the first (provision.ts) and every self-update
 * (an upload without it turns logs off again). The service logs structured lines only: failed
 * source reads by check and status (github-read.ts), never tokens or response bodies.
 */
export const SERVICE_OBSERVABILITY = { enabled: true, head_sampling_rate: 1 };
/** Declared only for full installations: it needs the containers scope bootstrap lacks. */
export const SERVICE_CONTAINERS = [{ class_name: 'InstallationBuilder' }];
/**
 * Binding types a self-update keeps from the running version instead of re-sending:
 * every var and secret provision.ts set, so no secret value ever leaves this service.
 */
export const SERVICE_KEPT_BINDING_TYPES = ['plain_text', 'json', 'secret_text', 'secret_key'];

/** The multipart body of a Workers script upload (PUT /workers/scripts/:name). */
export function serviceScriptForm(
  metadata: Record<string, unknown>,
  source: string | ArrayBuffer
): FormData {
  const body = new FormData();
  body.set('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  body.set(
    SERVICE_MAIN_MODULE,
    new Blob([source], { type: 'application/javascript+module' }),
    SERVICE_MAIN_MODULE
  );
  return body;
}

/**
 * Metadata for replacing the running service's code (self-update.ts): keeps every var and
 * secret, re-declares the Durable Object bindings (plus the builder's bucket and container
 * for a full installation) and sends no migrations.
 */
export function serviceUpdateMetadata(options: {
  version: string;
  sourceCommit: string;
  artifactsBucket?: string;
}): Record<string, unknown> {
  const full = options.artifactsBucket !== undefined;
  return {
    main_module: SERVICE_MAIN_MODULE,
    compatibility_date: SERVICE_COMPATIBILITY_DATE,
    ...(full ? { containers: SERVICE_CONTAINERS } : {}),
    bindings: [
      ...SERVICE_DURABLE_OBJECT_BINDINGS,
      ...(full ? [serviceArtifactsBinding(options.artifactsBucket as string)] : []),
    ],
    keep_bindings: SERVICE_KEPT_BINDING_TYPES,
    observability: SERVICE_OBSERVABILITY,
    // Durable Objects otherwise keep their old code until idle, for up to five minutes
    // (wrangler's DEFAULT_DURABLE_OBJECTS_CODE_UPDATE_STRATEGY; observed on staging: the
    // uploaded version was live at 100% while the coordinator still ran the old code).
    code_update_strategy: { mode: 'immediate' },
    annotations: {
      'workers/message': `SAM service ${options.version.slice(0, 12)} from ${options.sourceCommit.slice(0, 12)}`,
    },
  };
}
