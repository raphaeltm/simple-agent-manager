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
