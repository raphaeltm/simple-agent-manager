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
  /**
   * Seconds between the coordinator alarm's checks of an unsettled job (accept, record success,
   * self-update) (default 30, 5-300). The builder's own alarm watches the container.
   */
  JOB_WATCH_SECONDS?: string;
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
  /** Seconds the builder allows for building the deployed commit's service bundle (default 300). */
  SERVICE_BUNDLE_BUILD_SECONDS?: string;
  /** Largest service bundle the builder accepts, in bytes (default and ceiling 10 MiB). */
  SERVICE_BUNDLE_MAX_BYTES?: string;
  /** Upload attempts a self-update makes before recording a failure (default 3). */
  SERVICE_UPDATE_MAX_ATTEMPTS?: string;
  /** Lifetime of a build's internal repo read token, in seconds (default 1800). */
  SOURCE_READ_TOKEN_SECONDS?: string;
  /** Hours between scheduled syncs of the internal repo from GitHub main (default 24). */
  SOURCE_SYNC_INTERVAL_HOURS?: string;
  /** Deadline of one sync job, in seconds (default 900). */
  SOURCE_SYNC_MAX_SECONDS?: string;
  /** Container instance type for sync jobs (default standard-1). */
  SOURCE_SYNC_INSTANCE?: string;
  /** Largest pack one sync push may send, in bytes (default 48 MiB; Artifacts caps a push at 64 MiB). */
  SOURCE_SYNC_MAX_PUSH_BYTES?: string;
  /** Most objects one sync push may send (default 40,000; Artifacts caps a push at 50,000). */
  SOURCE_SYNC_MAX_PUSH_OBJECTS?: string;
  /** Minutes before a fill that stopped after making progress continues (default 10). */
  INTERNAL_REPO_FILL_RETRY_MINUTES?: string;
  /** Lifetime of an agent's internal repo push token, in seconds (default 1800, 60-7200). */
  AGENT_PUSH_TOKEN_SECONDS?: string;
  /** Agent calls the audit log keeps (default 200, at most 250). */
  AGENT_AUDIT_MAX_ENTRIES?: string;
  /** Days an agent call stays in the audit log (default 30). */
  AGENT_AUDIT_RETENTION_DAYS?: string;
  /** Log lines a job status answer carries (default 40, at most 40: the builder keeps 40). */
  AGENT_JOB_LOG_LINES?: string;
  /** Minutes the queue's head has to deploy once the slot is free (default 10). */
  AGENT_QUEUE_GRACE_MINUTES?: string;
  /** Minutes a queue reservation lives unless renewed by reserving again (default 480). */
  AGENT_QUEUE_RESERVATION_MINUTES?: string;
  /** Live-check minutes a deploy holds the slot for after the expected deploy time (default 30). */
  AGENT_QUEUE_DEFAULT_HOLD_MINUTES?: string;
  /** Largest `holdMinutes` a deploy may ask for (default 120). */
  AGENT_QUEUE_MAX_HOLD_MINUTES?: string;
  /** Minutes a deploy is expected to take, added to every hold (default 30; 0 allowed). */
  AGENT_QUEUE_EXPECTED_DEPLOY_MINUTES?: string;
  /**
   * The owner's read-only GitHub token (github-token.ts), a Worker secret set and removed from
   * the service page. Sent only to GitHub's API and raw hosts; never shown or logged.
   */
  GITHUB_READ_TOKEN?: string;
  /** Seconds one action may spend on GitHub reads, retries included (default 45, at most 300). */
  GITHUB_READ_BUDGET_SECONDS?: string;
  /** Attempts per GitHub read (default 3, at most 6). */
  GITHUB_READ_ATTEMPTS?: string;
  /** First retry delay in ms, doubled per attempt (default 1000; 0 disables waiting). */
  GITHUB_READ_BACKOFF_MS?: string;
  /** Most entries the queue keeps (default 50, at most 60). */
  AGENT_QUEUE_MAX_ENTRIES?: string;
  /** Places one user (project and user) may hold in the queue, the hold included (default 3). */
  AGENT_QUEUE_MAX_ENTRIES_PER_USER?: string;
}

/** The subset of Durable Object storage the coordinator uses. */
export interface ServiceStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  transaction<T>(work: (storage: ServiceStorage) => Promise<T>): Promise<T>;
  /** Durable Object alarms; optional so storage fakes without alarms still type-check. */
  getAlarm?(): Promise<number | null>;
  setAlarm?(time: number): Promise<void>;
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
  /**
   * Present (always true) on a job requested while staging mode was on (staging-mode.ts): the
   * builder verifies the source without order, and the engine accepts a database ahead of the
   * code on a takeover and rolls new container images out in one step. Absent means production behaviour.
   */
  stagingMode?: true;
  /**
   * Present (always true) on an owner-approved update across a replaced GitHub history
   * (history-replaced.ts): the builder re-checks that condition instead of the forward-only
   * order. Never on an agent's job.
   */
  historyReplaced?: true;
}

export interface RequestedJob {
  id: string;
  config: BuilderJobConfig;
  accepted: boolean;
  cancelledBeforeStart?: boolean;
  /**
   * An agent deploy under staging mode's source policy (agent-deploy.ts): any commit in the
   * internal repo, older or agent-written. Its service bundle never replaces this service
   * (self-update.ts), so the controller cannot be downgraded or swapped by a staging deploy.
   */
  stagingSource?: true;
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
  pendingUpdate?: {
    sourceCommit: string;
    approvalHash: string;
    expires: number;
    /** The deployed commit whose replaced history the owner is shown and asked to cross. */
    historyReplacedFrom?: string;
  };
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
  finishedAt?: number;
  /** When the build container last reported its status. */
  observedAt?: number;
  checkpoint?: BuildCheckpoint;
  failure?: BuildFailure;
  serviceBundle?: ServiceBundleRecord;
  sourceOrigin?: 'internal' | 'github';
}
