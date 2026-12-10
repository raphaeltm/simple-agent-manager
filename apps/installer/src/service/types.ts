// Types for the owner-account installation service. The service is bundled into
// one Worker module (scripts/build-service.mjs) and uploaded by provision.ts.
import type { AdoptionTarget, InstallationConfig } from '../installation-plan';
import type { ServiceBundleRecord } from './builder-bundle';
import type { ServiceUpdateRecord } from './self-update';

/** Bindings and vars provision.ts uploads with the service (all vars are strings). */
export interface ServiceEnv {
  MAINTENANCE: DurableObjectNamespace;
  BUILDER: DurableObjectNamespace;
  BUILDER_ARTIFACTS?: R2Bucket;
  INSTALLER_ORIGIN?: string;
  CLAIM_EXPIRES?: string;
  INSTALLATION_ID?: string;
  BOOTSTRAP_IDENTITY?: string;
  CLIENT_RECOVERY_REQUIRED?: string;
  OWNER_KEY_HASH?: string;
  OWNER_SESSION_TTL_SECONDS?: string;
  OWNER_RECOVERY_WINDOW_SECONDS?: string;
  OWNER_RECOVERY_MAX_ATTEMPTS?: string;
  OWNER_ROTATION_TTL_SECONDS?: string;
  INSTALLATION_CONFIG?: string;
  CF_ACCOUNT_ID?: string;
  SAM_ARTIFACTS_BUCKET?: string;
  ARTIFACT_BASE_URL?: string;
  PROGRESS_REFRESH_SECONDS?: string;
  BUILD_ESTIMATE_MINUTES?: string;
  BUILDER_CONTROL_SECRET?: string;
  BUILDER_MAX_SECONDS?: string;
  BUILDER_POLL_SECONDS?: string;
  BUILDER_INSTANCE?: string;
  CF_API_TOKEN?: string;
  CF_RUNTIME_API_TOKEN?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  PULUMI_CONFIG_PASSPHRASE?: string;
  /** Seconds the builder allows for building the deployed commit's service bundle (default 600). */
  SERVICE_BUNDLE_BUILD_SECONDS?: string;
  /** Largest service bundle the builder accepts, in bytes (default and ceiling 10 MiB). */
  SERVICE_BUNDLE_MAX_BYTES?: string;
  /** Upload attempts a self-update makes before recording a failure (default 3). */
  SERVICE_UPDATE_MAX_ATTEMPTS?: string;
}

/** The subset of Durable Object storage the coordinator uses. */
export interface ServiceStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  transaction<T>(work: (storage: ServiceStorage) => Promise<T>): Promise<T>;
}
export interface ServiceState {
  storage: ServiceStorage;
}
/** What the job module needs from the coordinator. */
export interface ServiceContext {
  state: ServiceState;
  env: ServiceEnv;
}

export interface OwnerRecord {
  recoveryHash: string;
  sessionHash: string;
  sessionExpires: number;
  claimedAt: number;
  pendingRecovery?: { hash: string; id: string; expires: number };
}

export type ServiceInstallationConfig = InstallationConfig;
export type ServiceAdoption = AdoptionTarget;

/** The configuration the coordinator sends to the builder's /start. */
export interface BuilderJobConfig extends Omit<InstallationConfig, 'adoption'> {
  prefix: string;
  environment: string;
  jobId?: string;
  previousSourceCommit?: string;
  adoption?: { stateBucket: string; takeover: boolean };
}

export interface RequestedJob {
  id: string;
  config: BuilderJobConfig;
  accepted: boolean;
  cancelledBeforeStart?: boolean;
}
export interface InstallationManifest {
  config: ServiceInstallationConfig;
  sourceMode: string;
  createdAt: number;
  customSource?: unknown;
  lastSuccessfulCommit?: string;
  updatedAt?: number;
  requestedJobId?: string;
  requestedJob?: RequestedJob;
  pendingUpdate?: { sourceCommit: string; approvalHash: string; expires: number };
  /** The service's update of its own Worker after the last successful job (self-update.ts). */
  serviceUpdate?: ServiceUpdateRecord;
}

export interface BuildCheckpoint {
  schemaVersion: 1;
  fingerprint: string;
  completed: string[];
  status: string;
  activePhase?: string;
  timings?: BuildTimings;
}
export interface BuildTimings {
  phases: Record<string, number>;
  commands: { phase: string; label: string; ms: number }[];
}
export interface BuildFailure {
  step: string;
  code?: number;
  reason?: string;
  tail?: string[];
}
/** The builder's public job view (`InstallationBuilder.publicJob`). */
export interface BuilderJobView {
  status: string;
  jobId?: string;
  sourceCommit?: string;
  deadline?: number;
  startedAt?: number;
  checkpoint?: BuildCheckpoint;
  failure?: BuildFailure;
  serviceBundle?: ServiceBundleRecord;
}
