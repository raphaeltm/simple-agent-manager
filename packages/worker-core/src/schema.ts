// FILE SIZE EXCEPTION: Database schema — splitting creates import complexity. See .claude/rules/18-file-size-limits.md
//
// =============================================================================
// SCHEMA DOCUMENTATION
// =============================================================================
//
// Timestamp conventions:
//   - BetterAuth tables (users, sessions, accounts, verifications, agentSettings,
//     apiTokens) use `integer('...', { mode: 'timestamp_ms' })` which stores
//     millisecond-epoch integers. Drizzle auto-converts JS Date objects.
//   - All other tables use `text('...')` with `DEFAULT CURRENT_TIMESTAMP` or
//     `DEFAULT (datetime('now'))`, storing ISO-8601 strings (e.g. "2026-04-12 14:30:00").
//     These are compared as strings in SQL and parsed with `new Date()` in TypeScript.
//
// Encryption model:
//   - Fields named `encryptedToken` / `storedValue` / `storedContent` hold
//     AES-256-GCM ciphertext (base64-encoded).
//   - Fields named `iv` / `valueIv` / `contentIv` hold the initialization vector
//     (base64-encoded, 12 bytes random per encryption via Web Crypto API).
//   - Key management: ENCRYPTION_KEY env var (base64-encoded 256-bit key), with
//     optional purpose-specific overrides (PLATFORM_CREDENTIAL_ENCRYPTION_KEY, etc.).
//   - Encrypt/decrypt logic: `apps/api/src/services/encryption.ts`
//   - File-specific encryption: `apps/api/src/services/file-encryption.ts`
//
// onDelete policy rationale:
//   - 'cascade': Used when child rows are meaningless without the parent
//     (e.g. sessions without a user, tasks without a project).
//   - 'set null': Used when the child row has independent value and should
//     survive parent deletion (e.g. workspaces survive node deletion,
//     compliance runs survive exception request deletion, tasks survive
//     node deletion via autoProvisionedNodeId).
//   - No FK constraint: Used for cross-table soft references where the
//     referenced entity may not exist in D1 (e.g. chatSessionId references
//     a session in the ProjectData Durable Object, not a D1 table).
//
// Credential tables:
//   - `credentials`: Legacy per-user/project credentials (BYOC model) plus
//     non-user-facing capacity-source FK mirrors. Users provide their own cloud
//     provider tokens and agent API keys. Encrypted per credential, cascade on
//     user delete.
//   - `platformCredentials`: Admin-managed fallback credentials shared across
//     users. Used when a user lacks their own credential. No cascade on creator
//     delete (uses bare reference) since the credential serves all users.
//
// =============================================================================

import {
  DEFAULT_WORKSPACE_PROFILE,
  INBOX_CONVERSATION_ENTRY_KINDS,
} from '@simple-agent-manager/shared';
import { sql } from 'drizzle-orm';
import {
  type AnySQLiteColumn,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

const capacityPlacementColumns = () => ({
  /** Capacity pool selected for placement/provisioning. Null for legacy rows. */
  capacityPoolId: text('capacity_pool_id').references(() => capacityPools.id, {
    onDelete: 'set null',
  }),
  /** Scope snapshot for the selected capacity pool: 'installation' | 'user' | 'project'. */
  capacityPoolScope: text('capacity_pool_scope'),
  /** Pool revision used for placement; copied so later edits do not rewrite audit history. */
  capacityPoolRevision: integer('capacity_pool_revision'),
  /** Capacity source selected from the pool. */
  capacitySourceId: text('capacity_source_id').references(() => capacitySources.id, {
    onDelete: 'set null',
  }),
  /** Capacity source row generation used for final authority checks. */
  capacitySourceGeneration: integer('capacity_source_generation'),
  /** Non-secret capacity source external reference snapshot used for attachment fencing. */
  capacitySourceExternalRef: text('capacity_source_external_ref'),
  /** Capacity pool candidate selected for placement/provisioning. Snapshot only. */
  capacityPoolCandidateId: text('capacity_pool_candidate_id'),
  /** Credential provenance snapshot used for placement/provisioning, without secret material. */
  placementCredentialSource: text('placement_credential_source'),
  /** Non-secret reference to the canonical credential record used for placement/provisioning. */
  placementCredentialReference: text('placement_credential_reference'),
  /** Optional credential version snapshot for future rotating credential records. */
  placementCredentialVersion: integer('placement_credential_version'),
  /** Effective placement settings generation used to derive the selected authority. */
  selectionSettingsVersion: integer('selection_settings_version'),
  /** Stable semantic authority for the selected pool/source/candidate/settings plan. */
  capacityAuthorityGeneration: integer('capacity_authority_generation'),
  /** Project scope snapshot for project-scoped pools. */
  capacityPoolProjectId: text('capacity_pool_project_id').references(() => projects.id, {
    onDelete: 'set null',
  }),
  /** Workload role used for placement, e.g. 'workspace' or 'deployment'. */
  workloadRole: text('workload_role'),
  /** Provider-native offering selected from a compute pool. */
  providerInstanceType: text('provider_instance_type'),
  providerInstanceVcpuCount: integer('provider_instance_vcpu_count'),
  providerInstanceMemoryMb: integer('provider_instance_memory_mb'),
  providerInstanceDiskGb: integer('provider_instance_disk_gb'),
  providerInstanceBootDiskSizeGb: integer('provider_instance_boot_disk_size_gb'),
  providerInstanceImage: text('provider_instance_image'),
  providerInstanceArchitecture: text('provider_instance_architecture'),
  providerInstancePriceDisplay: text('provider_instance_price_display'),
  providerInstancePriceCurrency: text('provider_instance_price_currency'),
  providerInstancePriceMonthlyCents: integer('provider_instance_price_monthly_cents'),
  providerInstancePriceHourlyMicros: integer('provider_instance_price_hourly_micros'),
});

// =============================================================================
// Users (BetterAuth compatible + custom fields)
// BetterAuth requires integer timestamps with mode: 'timestamp_ms' so that
// Drizzle converts Date objects to millisecond integers for D1 storage.
// =============================================================================
export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull(),
  emailVerified: integer('email_verified', { mode: 'boolean' }).notNull().default(false),
  name: text('name'),
  image: text('image'),
  // Custom fields
  githubId: text('github_id').unique(),
  avatarUrl: text('avatar_url'),
  // User approval / invite-only mode
  role: text('role').notNull().default('user'), // 'superadmin' | 'admin' | 'user'
  status: text('status').notNull().default('active'), // 'active' | 'pending' | 'suspended'
  /** Start of the current suspension; null unless suspended (migration 0270). */
  suspendedAt: integer('suspended_at', { mode: 'timestamp_ms' }),
  /** At least one confirmed second factor (migration 0273). Read with every session. */
  twoFactorEnabled: integer('two_factor_enabled', { mode: 'boolean' }).notNull().default(false),
  /** When a second factor or the recovery codes last changed (migration 0284). */
  twoFactorChangedAt: integer('two_factor_changed_at'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' })
    .notNull()
    .default(sql`(cast(unixepoch() * 1000 as integer))`),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
    .notNull()
    .default(sql`(cast(unixepoch() * 1000 as integer))`),
});

// =============================================================================
// Platform Settings
// =============================================================================
export const platformSettings = sqliteTable('platform_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at')
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedBy: text('updated_by').references(() => users.id, { onDelete: 'set null' }),
});

// =============================================================================
// AI Spend Rate Limits
// =============================================================================
export const aiSpendRateLimits = sqliteTable(
  'ai_spend_rate_limits',
  {
    bucket: text('bucket').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    windowStart: integer('window_start').notNull(),
    count: integer('count').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.bucket, table.userId] }),
  })
);

// =============================================================================
// Workspace Callback Token Renewal Rate Limits
// =============================================================================
export const workspaceCallbackTokenRenewalRateLimits = sqliteTable(
  'workspace_callback_token_renewal_rate_limits',
  {
    workspaceId: text('workspace_id')
      .primaryKey()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    windowStart: integer('window_start').notNull(),
    count: integer('count').notNull(),
  }
);

/** Per-workspace counters for SAM MCP token renewal (migration 0283). */
export const workspaceMcpTokenRenewalRateLimits = sqliteTable(
  'workspace_mcp_token_renewal_rate_limits',
  {
    workspaceId: text('workspace_id')
      .primaryKey()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    windowStart: integer('window_start').notNull(),
    count: integer('count').notNull(),
  }
);

// =============================================================================
// Sessions (BetterAuth)
// =============================================================================
export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    token: text('token').notNull().unique(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(cast(unixepoch() * 1000 as integer))`),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(cast(unixepoch() * 1000 as integer))`),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /**
     * A lifetime refresh may not extend (migration 0234). Set only on agent sign-in sessions;
     * NULL for every other session. Enforced by `session.update.before` in auth.ts.
     */
    hardExpiresAt: integer('hard_expires_at', { mode: 'timestamp_ms' }),
    /**
     * When and how this session proved a second factor (migration 0273). NULL for a user with
     * two-factor on means the session is still waiting for it (`services/two-factor/`).
     */
    twoFactorVerifiedAt: integer('two_factor_verified_at', { mode: 'timestamp_ms' }),
    twoFactorMethod: text('two_factor_method'),
  },
  (table) => ({
    userIdIdx: index('idx_sessions_user_id').on(table.userId),
  })
);

// =============================================================================
// Two-factor authentication (migration 0273, services/two-factor/). Times are ms.
// =============================================================================
/** One authenticator app per user; the secret is AES-GCM encrypted with ENCRYPTION_KEY. */
export const userTotpFactors = sqliteTable('user_totp_factors', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  secretCiphertext: text('secret_ciphertext').notNull(),
  secretIv: text('secret_iv').notNull(),
  /** NULL while setup is unconfirmed; such a row is not a factor. */
  confirmedAt: integer('confirmed_at'),
  /** Last accepted TOTP time step: a code for this step or earlier is a replay. */
  lastUsedStep: integer('last_used_step'),
  createdAt: integer('created_at').notNull(),
});

/** WebAuthn credentials registered as a second factor (base64url ids and keys). */
export const userPasskeys = sqliteTable(
  'user_passkeys',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    credentialId: text('credential_id').notNull(),
    publicKey: text('public_key').notNull(),
    counter: integer('counter').notNull().default(0),
    transports: text('transports'),
    deviceType: text('device_type'),
    backedUp: integer('backed_up', { mode: 'boolean' }).notNull().default(false),
    name: text('name').notNull(),
    createdAt: integer('created_at').notNull(),
    lastUsedAt: integer('last_used_at'),
  },
  (table) => ({
    userIdIdx: index('idx_user_passkeys_user_id').on(table.userId),
    credentialIdIdx: uniqueIndex('idx_user_passkeys_credential_id').on(table.credentialId),
  })
);

/** Single-use recovery codes, stored only as keyed hashes. */
export const userRecoveryCodes = sqliteTable(
  'user_recovery_codes',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    usedAt: integer('used_at'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => ({
    userHashIdx: uniqueIndex('idx_user_recovery_codes_user_hash').on(table.userId, table.codeHash),
  })
);

/** Consecutive failed second-factor attempts per user, across sessions. */
export const userTwoFactorAttempts = sqliteTable('user_two_factor_attempts', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  failedCount: integer('failed_count').notNull().default(0),
  lockedUntil: integer('locked_until'),
  updatedAt: integer('updated_at').notNull(),
});

/**
 * Accepted agent sign-ins through workload identity (`services/agent-sign-in/`). Each row is
 * the audit record, the replay guard (unique issuer + jti) and one unit of the per-principal
 * rate limit. No foreign keys: the record outlives sign-out and user deletion. Times are ms.
 */
export const agentSignIns = sqliteTable(
  'agent_sign_ins',
  {
    id: text('id').primaryKey(),
    issuer: text('issuer').notNull(),
    jti: text('jti').notNull(),
    sourceSubject: text('source_subject').notNull(),
    sourceProjectId: text('source_project_id').notNull(),
    sourceUserId: text('source_user_id').notNull(),
    sourceAgentProfileId: text('source_agent_profile_id'),
    sourceTaskId: text('source_task_id'),
    sourceWorkspaceId: text('source_workspace_id'),
    targetUserId: text('target_user_id').notNull(),
    sessionId: text('session_id'),
    tokenExpiresAt: integer('token_expires_at').notNull(),
    sessionExpiresAt: integer('session_expires_at').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => ({
    issuerJtiIdx: uniqueIndex('idx_agent_sign_ins_issuer_jti').on(table.issuer, table.jti),
    principalCreatedIdx: index('idx_agent_sign_ins_principal_created').on(
      table.issuer,
      table.sourceProjectId,
      table.sourceUserId,
      table.createdAt
    ),
    sessionIdx: index('idx_agent_sign_ins_session').on(table.sessionId),
  })
);

// =============================================================================
// Accounts (BetterAuth OAuth providers)
// =============================================================================
export const accounts = sqliteTable(
  'accounts',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: integer('access_token_expires_at', { mode: 'timestamp_ms' }),
    refreshTokenExpiresAt: integer('refresh_token_expires_at', { mode: 'timestamp_ms' }),
    scope: text('scope'),
    password: text('password'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(cast(unixepoch() * 1000 as integer))`),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(cast(unixepoch() * 1000 as integer))`),
  },
  (table) => ({
    userIdIdx: index('idx_accounts_user_id').on(table.userId),
  })
);

// =============================================================================
// Verifications (BetterAuth)
// =============================================================================
export const verifications = sqliteTable(
  'verifications',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(cast(unixepoch() * 1000 as integer))`),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(cast(unixepoch() * 1000 as integer))`),
  },
  (table) => ({
    identifierIdx: index('idx_verifications_identifier').on(table.identifier),
  })
);

// =============================================================================
// Credentials (per-user encrypted cloud provider tokens and agent API keys)
//
// BYOC (Bring-Your-Own-Cloud) model: users supply their own Hetzner/Scaleway
// tokens and agent API keys. Tokens are NEVER stored as env vars — they are
// encrypted per-user with AES-256-GCM and stored here.
//
// See also: `platformCredentials` table below for admin-managed fallback keys.
// =============================================================================
export const credentials = sqliteTable(
  'credentials',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }), // User deletion removes all their credentials
    /**
     * Null for user-scoped credentials (legacy, default). Set to project id for project-scoped
     * overrides — resolution picks project-scoped first, falls back to user-scoped.
     */
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    credentialType: text('credential_type').notNull().default('cloud-provider'),
    /** Null for cloud-provider credentials; set to 'claude-code' | 'openai-codex' for agent keys. */
    agentType: text('agent_type'),
    credentialKind: text('credential_kind').notNull().default('api-key'), // 'api-key' | 'oauth-token'
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    /** AES-256-GCM ciphertext (base64). Decrypt via `services/encryption.ts:decrypt()`. */
    encryptedToken: text('encrypted_token').notNull(),
    /** AES-256-GCM initialization vector (base64, 12 bytes random per encryption). */
    iv: text('iv').notNull(),
    createdAt: text('created_at') // ISO-8601 text timestamp
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at') // ISO-8601 text timestamp
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    deleteProjectIdIdx: index('idx_delete_credentials_project_id').on(table.projectId),
    userAgentKindUserScope: uniqueIndex('idx_credentials_user_agent_kind_user_scope')
      .on(table.userId, table.agentType, table.credentialKind)
      .where(sql`credential_type = 'agent-api-key' AND project_id IS NULL`),
    userAgentKindProjectScope: uniqueIndex('idx_credentials_user_agent_kind_project_scope')
      .on(table.userId, table.projectId, table.agentType, table.credentialKind)
      .where(sql`credential_type = 'agent-api-key' AND project_id IS NOT NULL`),
    activeCredential: index('idx_credentials_active')
      .on(table.userId, table.projectId, table.agentType, table.isActive)
      .where(sql`credential_type = 'agent-api-key' AND is_active = 1`),
    // GCP workload identity pool ownership probe (migration 0262).
    gcpCloudCredential: index('idx_credentials_gcp_cloud')
      .on(table.id)
      .where(sql`provider = 'gcp' AND credential_type = 'cloud-provider'`),
  })
);

// =============================================================================
// Agent Credential Setup Sessions (guided Cloudflare Sandbox native login)
//
// Ephemeral, short-lived (TTL ~10-15 min) sessions that run the provider login
// CLI inside a Cloudflare Sandbox,
// capture the resulting credential server-side, and save it via the normal
// encrypted credentials path. SECURITY: NO secret/credential material is ever
// stored on this table — only non-secret lifecycle metadata.
// =============================================================================
export const agentCredentialSetupSessions = sqliteTable(
  'agent_credential_setup_sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Null for user-scoped setup; set to project id for a project-scoped override. */
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    scope: text('scope').notNull().default('user'), // 'user' | 'project'
    agentType: text('agent_type').notNull(),
    credentialKind: text('credential_kind').notNull().default('oauth-token'),
    /** creating|admitting|provisioning|waiting_for_user|exchanging|capturing|saving|completed|failed|cancelled|expired */
    status: text('status').notNull().default('creating'),
    /** Cloudflare Sandbox id (== setup session id, 1:1, never shared across users). */
    sandboxId: text('sandbox_id').notNull(),
    /** Concurrency-pool lease id; released on teardown. */
    poolLeaseId: text('pool_lease_id'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    startedAt: text('started_at'),
    expiresAt: text('expires_at').notNull(),
    completedAt: text('completed_at'),
  },
  (table) => ({
    deleteProjectIdIdx: index('idx_delete_agent_credential_setup_sessions_project_id').on(
      table.projectId
    ),
    oneActive: uniqueIndex('idx_acss_one_active')
      .on(table.userId, table.agentType)
      .where(
        sql`status IN ('creating', 'admitting', 'provisioning', 'waiting_for_user', 'exchanging', 'capturing', 'saving')`
      ),
    sweep: index('idx_acss_sweep').on(table.status, table.expiresAt),
    userLookup: index('idx_acss_user').on(table.userId, table.createdAt),
  })
);

// =============================================================================
// GitHub App Installations
// =============================================================================
export const githubInstallationAccounts = sqliteTable(
  'github_installation_accounts',
  {
    installationId: text('installation_id').primaryKey(),
    accountType: text('account_type').notNull(),
    accountName: text('account_name').notNull(),
    accountNameNormalized: text('normalized_account_name').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    uninstalledAt: text('uninstalled_at'),
  },
  (table) => ({
    activeLookupIdx: index('idx_github_installation_accounts_lookup')
      .on(table.accountType, table.accountNameNormalized)
      .where(sql`uninstalled_at IS NULL`),
  })
);

// Per-user SAM links to GitHub App installations. Account deletion/unlink flows
// may remove these rows for the deleting user only; they must not remove
// canonical shared org state in `github_installation_accounts`.
export const githubInstallations = sqliteTable(
  'github_installations',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    installationId: text('installation_id').notNull(),
    externalInstallationId: text('external_installation_id'),
    accountType: text('account_type').notNull(),
    accountName: text('account_name').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    userInstallationIdx: uniqueIndex('idx_github_installations_user_external_installation')
      .on(table.userId, table.externalInstallationId)
      .where(sql`external_installation_id IS NOT NULL`),
  })
);

// =============================================================================
// Projects
// =============================================================================
export const projects = sqliteTable(
  'projects',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    normalizedName: text('normalized_name').notNull(),
    description: text('description'),
    installationId: text('installation_id')
      .notNull()
      .references(() => githubInstallations.id, { onDelete: 'cascade' }),
    repository: text('repository').notNull(),
    defaultBranch: text('default_branch').notNull().default('main'),
    /** Repo provider: 'github' (default) or 'artifacts' (Cloudflare Artifacts). */
    repoProvider: text('repo_provider').notNull().default('github'),
    /** SAM Git repository name, including a reservation before creation completes. */
    artifactsRepoId: text('artifacts_repo_id'),
    internalGitUrl: text('internal_git_url'),
    githubRepoId: integer('github_repo_id'),
    githubRepoNodeId: text('github_repo_node_id'),
    // Per-project defaults (null = use platform defaults from env vars).
    // Resolved via `resolveProjectScalingConfig()` in task-runner and node services.
    defaultVmSize: text('default_vm_size'),
    /** Project-layer modern workload requirements JSON. Null = inherit lower layers. */
    resourceRequirementsJson: text('resource_requirements_json'),
    defaultAgentType: text('default_agent_type'),
    defaultWorkspaceProfile: text('default_workspace_profile'),
    /** Default devcontainer config name for new workspaces. null = auto-discover default. */
    defaultDevcontainerConfigName: text('default_devcontainer_config_name'),
    /**
     * Retired 2026-11-14. The effective compute pool decides VM provider and location; this
     * column is kept for history only and is neither read nor written.
     */
    defaultProvider: text('default_provider'),
    /** Retired 2026-11-14 with `defaultProvider`. Neither read nor written. */
    defaultLocation: text('default_location'),
    /** Per-agent-type model + permission mode overrides.
     *  JSON: Record<AgentType, { model?: string | null, permissionMode?: string | null }>
     *  Null/missing for an agent type = fall through to user-level agent_settings. */
    agentDefaults: text('agent_defaults'),
    workspaceIdleTimeoutMs: integer('workspace_idle_timeout_ms'),
    nodeIdleTimeoutMs: integer('node_idle_timeout_ms'),
    // Per-project scaling parameters (null = use platform default from env).
    // See SCALING_PARAMS registry in shared constants for metadata.
    taskExecutionTimeoutMs: integer('task_execution_timeout_ms'),
    maxConcurrentTasks: integer('max_concurrent_tasks'),
    maxDispatchDepth: integer('max_dispatch_depth'),
    maxSubTasksPerTask: integer('max_sub_tasks_per_task'),
    warmNodeTimeoutMs: integer('warm_node_timeout_ms'),
    /**
     * Retired 2026-09-25. The per-node workspace-count cap no longer exists; placement is decided
     * by CPU/memory/disk reservations and exclusiveNode. The column stays for audit history only
     * (never read, never written, not exposed by the API).
     */
    maxWorkspacesPerNode: integer('max_workspaces_per_node'),
    nodeCpuThresholdPercent: integer('node_cpu_threshold_percent'),
    nodeMemoryThresholdPercent: integer('node_memory_threshold_percent'),
    /** Per-project max triggers override. null = use platform default (MAX_TRIGGERS_PER_PROJECT). */
    maxTriggers: integer('max_triggers'),
    /**
     * JSON array of Cloudflare-hosted model ids agents may call with run_ai_model.
     * null = SAM defaults; '[]' = none. Profiles and skills can override (most specific wins).
     */
    agentModelsJson: text('agent_models_json'),
    /** Monthly spending limit for agent model calls, in cents. null = installation default. */
    agentModelsMonthlyBudgetCents: integer('agent_models_monthly_budget_cents'),
    status: text('status').notNull().default('active'),
    lastActivityAt: text('last_activity_at'),
    activeSessionCount: integer('active_session_count').notNull().default(0),
    createdBy: text('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    userIdIdx: index('idx_projects_user_id').on(table.userId),
    installationIdIdx: index('idx_projects_installation_id').on(table.installationId),
    userNormalizedNameUnique: uniqueIndex('idx_projects_user_normalized_name').on(
      table.userId,
      table.normalizedName
    ),
    // Mirrors migration 0046: the system user (SYSTEM_USER_ID) is excluded from the
    // uniqueness invariant because the retired anonymous-trial product created one
    // project per trial under that single owner, and those historical rows remain.
    // The index still enforces uniqueness for real users.
    userInstallationRepoUnique: uniqueIndex('idx_projects_user_installation_repository')
      .on(table.userId, table.installationId, table.repository)
      .where(sql`user_id != 'system_anonymous_trials'`),
    userGithubRepoIdUnique: uniqueIndex('idx_projects_user_github_repo_id')
      .on(table.userId, table.githubRepoId)
      .where(sql`github_repo_id IS NOT NULL`),
    userArtifactsRepoUnique: uniqueIndex('idx_projects_user_artifacts_repo')
      .on(table.userId, table.artifactsRepoId)
      .where(sql`artifacts_repo_id IS NOT NULL`),
  })
);

export const projectMembers = sqliteTable(
  'project_members',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('owner'),
    status: text('status').notNull().default('active'),
    invitedBy: text('invited_by').references(() => users.id, { onDelete: 'set null' }),
    removedAt: text('removed_at'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.projectId, table.userId] }),
    userStatusIdx: index('idx_project_members_user_status').on(table.userId, table.status),
    projectStatusIdx: index('idx_project_members_project_status').on(table.projectId, table.status),
  })
);

export const projectOwnershipTransfers = sqliteTable('project_ownership_transfers', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull(),
  fromUserId: text('from_user_id').notNull(),
  toUserId: text('to_user_id').notNull(),
  initiatedBy: text('initiated_by').notNull(),
  completedAt: text('completed_at'),
  createdAt: text('created_at')
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const projectMemberOffboardingPlans = sqliteTable(
  'project_member_offboarding_plans',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    memberUserId: text('member_user_id').notNull(),
    requestedBy: text('requested_by').notNull(),
    status: text('status').notNull().default('preview'),
    resourceSummaryJson: text('resource_summary_json').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    expiresAt: text('expires_at').notNull(),
    appliedAt: text('applied_at'),
  },
  (table) => ({
    projectMemberStatusIdx: index('idx_project_offboarding_plans_project_member_status').on(
      table.projectId,
      table.memberUserId,
      table.status
    ),
  })
);

export const projectMemberOffboardingResourceActions = sqliteTable(
  'project_member_offboarding_resource_actions',
  {
    id: text('id').primaryKey(),
    planId: text('plan_id')
      .notNull()
      .references(() => projectMemberOffboardingPlans.id, { onDelete: 'cascade' }),
    resourceKind: text('resource_kind').notNull(),
    resourceId: text('resource_id').notNull(),
    credentialSourceBefore: text('credential_source_before').notNull(),
    attributionUserIdBefore: text('attribution_user_id_before'),
    attributionProjectIdBefore: text('attribution_project_id_before'),
    recommendedAction: text('recommended_action').notNull(),
    selectedAction: text('selected_action'),
    status: text('status').notNull().default('pending'),
    detailsJson: text('details_json').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    planKindIdx: index('idx_project_offboarding_actions_plan_kind').on(
      table.planId,
      table.resourceKind
    ),
  })
);

export const projectInviteLinks = sqliteTable(
  'project_invite_links',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    expiresAt: text('expires_at').notNull(),
    revokedAt: text('revoked_at'),
    revokedBy: text('revoked_by').references(() => users.id, { onDelete: 'set null' }),
    lastUsedAt: text('last_used_at'),
    useCount: integer('use_count').notNull().default(0),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    projectActiveIdx: index('idx_project_invite_links_project').on(
      table.projectId,
      table.revokedAt,
      table.expiresAt
    ),
  })
);

export const projectAccessRequests = sqliteTable(
  'project_access_requests',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    inviteLinkId: text('invite_link_id').references(() => projectInviteLinks.id, {
      onDelete: 'set null',
    }),
    requesterUserId: text('requester_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('pending'),
    githubAccessStatus: text('github_access_status').notNull().default('unchecked'),
    githubAccessCheckedAt: text('github_access_checked_at'),
    githubAccessMessage: text('github_access_message'),
    requestedAt: text('requested_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    decidedAt: text('decided_at'),
    decidedBy: text('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decisionNote: text('decision_note'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    deleteInviteLinkIdIdx: index('idx_delete_project_access_requests_invite_link_id').on(
      table.inviteLinkId
    ),
    projectRequesterUnique: uniqueIndex('idx_project_access_requests_project_requester').on(
      table.projectId,
      table.requesterUserId
    ),
    projectStatusIdx: index('idx_project_access_requests_project_status').on(
      table.projectId,
      table.status,
      table.requestedAt
    ),
  })
);

/** Per-project runtime environment variables injected into workspaces.
 *  Secret values are AES-256-GCM encrypted; non-secret values are stored in plaintext. */
/**
 * An agent's request for a named project runtime secret, fulfilled by a human through the
 * in-chat card (services/runtime-secret-requests.ts, migration 0236). Metadata only: the value
 * goes straight into project_runtime_env_vars, encrypted.
 */
export const runtimeSecretRequests = sqliteTable(
  'runtime_secret_requests',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    envKey: text('env_key').notNull(),
    reason: text('reason').notNull(),
    /** Requested lifetime of the stored value; NULL = no expiry. */
    ttlSeconds: integer('ttl_seconds'),
    status: text('status').notNull().default('pending'),
    requesterUserId: text('requester_user_id').notNull(),
    requestingTaskId: text('requesting_task_id').notNull(),
    requestingAuthorityTaskId: text('requesting_authority_task_id').notNull(),
    requestingChatSessionId: text('requesting_chat_session_id').notNull(),
    requestingAgentSessionId: text('requesting_agent_session_id'),
    requestingWorkspaceId: text('requesting_workspace_id'),
    /** Epoch ms after which a pending request can no longer be fulfilled. */
    expiresAt: integer('expires_at').notNull(),
    resolvedBy: text('resolved_by'),
    resolvedAt: integer('resolved_at'),
    /** Epoch ms the stored value expires, set when fulfilled with a TTL. */
    secretExpiresAt: integer('secret_expires_at'),
    replacedExisting: integer('replaced_existing', { mode: 'boolean' }).notNull().default(false),
    /** Epoch ms the agent's outcome notice was queued; NULL = not yet (the sweep retries). */
    notifiedAt: integer('notified_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    deleteProjectIdIdx: index('idx_delete_runtime_secret_requests_project_id').on(table.projectId),
    statusExpiresIdx: index('idx_runtime_secret_requests_status_expires').on(
      table.status,
      table.expiresAt
    ),
    sessionIdx: index('idx_runtime_secret_requests_session').on(
      table.requestingChatSessionId,
      table.status
    ),
    resolvedIdx: index('idx_runtime_secret_requests_resolved').on(table.resolvedAt),
    unnotifiedIdx: index('idx_runtime_secret_requests_unnotified')
      .on(table.resolvedAt)
      .where(sql`notified_at IS NULL AND status != 'pending'`),
  })
);

export type RuntimeSecretRequestRow = typeof runtimeSecretRequests.$inferSelect;

/**
 * Inbox asks (migration 0245, idea 01M7G03ZCQ6TM6CMEYDRKQ8ST9). One row per ask with no older
 * home; questions, permissions, secret requests and approvals keep their own stores and the inbox
 * reads them in place. Status changes are compare-and-set with `project_id` in the predicate.
 */
export const asks = sqliteTable(
  'asks',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** 'user' names assigneeUserId; 'team' is any active project member (claimable). */
    assigneeKind: text('assignee_kind').notNull().default('user'),
    assigneeUserId: text('assignee_user_id'),
    claimedByUserId: text('claimed_by_user_id'),
    kind: text('kind').notNull(),
    blocking: integer('blocking', { mode: 'boolean' }).notNull().default(false),
    title: text('title').notNull(),
    bodyMd: text('body_md'),
    answerSpecJson: text('answer_spec_json'),
    stepsJson: text('steps_json'),
    /** References only: `[{kind, id, label}]`, resolved with the reader's access. */
    linksJson: text('links_json'),
    dueHint: text('due_hint'),
    dueAt: integer('due_at'),
    sourceSessionId: text('source_session_id'),
    sourceTaskId: text('source_task_id'),
    sourceMessageId: text('source_message_id'),
    agentProfileId: text('agent_profile_id'),
    groupKey: text('group_key'),
    dedupeKey: text('dedupe_key'),
    status: text('status').notNull().default('open'),
    answerJson: text('answer_json'),
    resolvedByUserId: text('resolved_by_user_id'),
    resolvedAt: integer('resolved_at'),
    expiresAt: integer('expires_at'),
    /** Epoch ms the filing agent's notice that the ask closed was queued; NULL = the sweep retries. */
    notifiedAt: integer('notified_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    // Questions (`request_human_input`, slice G; migration 0247).
    /** The workspace the asking agent ran in, for the expiry outcome (task and runtime). */
    sourceWorkspaceId: text('source_workspace_id'),
    /** The `request_human_input` category (`HUMAN_INPUT_CATEGORIES`), when given. */
    category: text('category'),
    /** The notification sent for the ask; reminders resend its push, expiry checks its receipt. */
    notificationId: text('notification_id'),
    /** Next reminder (push resend); NULL when none is left. */
    nextEscalationAt: integer('next_escalation_at'),
    escalationCount: integer('escalation_count').notNull().default(0),
    /** Hard limit on how long an undelivered ask may be extended. */
    maxExpiresAt: integer('max_expires_at'),
    /** Human tasks: JSON array of ticked step indexes (0254); NULL when none is ticked. */
    stepsCheckedJson: text('steps_checked_json'),
    /** Kind 'error' (slice E, migration 0248): times the thing failed while the item was open. */
    failureCount: integer('failure_count').notNull().default(1),
  },
  (table) => ({
    openEscalationIdx: index('idx_asks_open_escalation')
      .on(table.nextEscalationAt)
      .where(sql`status = 'open' AND next_escalation_at IS NOT NULL`),
    openQuestionIdx: index('idx_asks_open_question')
      .on(table.projectId, table.sourceSessionId, table.createdAt)
      .where(sql`kind = 'question' AND status = 'open'`),
    assigneeStatusIdx: index('idx_asks_assignee_status').on(
      table.assigneeUserId,
      table.status,
      table.createdAt
    ),
    projectStatusIdx: index('idx_asks_project_status').on(
      table.projectId,
      table.status,
      table.createdAt
    ),
    // Insights · People "answered by the first person asked" (migration 0258).
    projectStatusResolvedIdx: index('idx_asks_project_status_resolved').on(
      table.projectId,
      table.status,
      table.resolvedAt
    ),
    sessionStatusIdx: index('idx_asks_session_status').on(table.sourceSessionId, table.status),
    openExpiryIdx: index('idx_asks_open_expiry')
      .on(table.expiresAt)
      .where(sql`status = 'open' AND expires_at IS NOT NULL`),
    unnotifiedIdx: index('idx_asks_unnotified')
      .on(table.resolvedAt)
      .where(sql`notified_at IS NULL AND status IN ('answered', 'done', 'archived', 'expired')`),
    // System error items (migration 0248).
    errorTaskIdx: index('idx_asks_error_task')
      .on(table.sourceTaskId, table.createdAt)
      .where(sql`kind = 'error'`),
    errorKeyIdx: index('idx_asks_error_key')
      .on(table.dedupeKey)
      .where(sql`kind = 'error' AND dedupe_key IS NOT NULL`),
    projectDedupeIdx: uniqueIndex('idx_asks_project_dedupe')
      .on(table.projectId, table.dedupeKey)
      .where(sql`dedupe_key IS NOT NULL`),
  })
);

/**
 * The generated brief on a Project Overview (inbox slice I, migration 0255). One row per project,
 * the brief's only home. Written by `refreshProjectBriefIfDue` (apps/api), read by
 * `readProjectBrief` (packages/operations). Times are epoch milliseconds.
 */
export const projectBriefs = sqliteTable('project_briefs', {
  projectId: text('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  /** NULL when the project was quiet at the last check. */
  briefJson: text('brief_json'),
  refAsksJson: text('ref_asks_json').notNull().default('[]'),
  refChatsJson: text('ref_chats_json').notNull().default('[]'),
  refAutomationsJson: text('ref_automations_json').notNull().default('[]'),
  refAccountsJson: text('ref_accounts_json').notNull().default('[]'),
  fingerprint: text('fingerprint'),
  generatedAt: integer('generated_at'),
  checkedAt: integer('checked_at'),
  stale: integer('stale').notNull().default(0),
  pendingSince: integer('pending_since'),
  /** Per-UTC-day generation budget: a daily cap by design, reset by a new day only. */
  generationDay: text('generation_day'),
  generationCount: integer('generation_count').notNull().default(0),
  lastError: text('last_error'),
  lastErrorAt: integer('last_error_at'),
  updatedAt: integer('updated_at').notNull(),
});

export type AskRow = typeof asks.$inferSelect;

/** Lifecycle of an ask, one row per change (human tasks, migration 0254). No discussion text. */
export const askActivity = sqliteTable(
  'ask_activity',
  {
    id: text('id').primaryKey(),
    askId: text('ask_id')
      .notNull()
      .references(() => asks.id, { onDelete: 'cascade' }),
    projectId: text('project_id').notNull(),
    /** 'user' | 'agent' | 'system' */
    actorKind: text('actor_kind').notNull(),
    actorId: text('actor_id'),
    kind: text('kind').notNull(),
    detailJson: text('detail_json'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => ({
    askCreatedIdx: index('idx_ask_activity_ask_created').on(table.askId, table.createdAt, table.id),
  })
);

export const projectRuntimeEnvVars = sqliteTable(
  'project_runtime_env_vars',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    envKey: text('env_key').notNull(),
    /** When isSecret=true: AES-256-GCM ciphertext (base64). When isSecret=false: plaintext value. */
    storedValue: text('stored_value').notNull(),
    /** AES-256-GCM IV (base64). Null when isSecret=false (value stored in plaintext). */
    valueIv: text('value_iv'),
    isSecret: integer('is_secret', { mode: 'boolean' }).notNull().default(false),
    /** Epoch ms after which the value must not be used; NULL = no expiry (0236). */
    expiresAt: integer('expires_at'),
    /** Request that supplied the current value (agent-collected); NULL = set manually (0236). */
    secretRequestId: text('secret_request_id').references(() => runtimeSecretRequests.id, {
      onDelete: 'set null',
    }),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    expiresIdx: index('idx_project_runtime_env_expires')
      .on(table.expiresAt)
      .where(sql`expires_at IS NOT NULL`),
    secretRequestIdx: index('idx_project_runtime_env_secret_request')
      .on(table.secretRequestId)
      .where(sql`secret_request_id IS NOT NULL`),
    projectKeyUnique: uniqueIndex('idx_project_runtime_env_project_key').on(
      table.projectId,
      table.envKey
    ),
    userProjectIdx: index('idx_project_runtime_env_user_project').on(table.userId, table.projectId),
  })
);

/** Per-project runtime files injected into workspaces (e.g. .env, config files).
 *  Secret files are AES-256-GCM encrypted; non-secret files are stored in plaintext. */
export const projectRuntimeFiles = sqliteTable(
  'project_runtime_files',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    filePath: text('file_path').notNull(),
    /** When isSecret=true: AES-256-GCM ciphertext (base64). When isSecret=false: plaintext content. */
    storedContent: text('stored_content').notNull(),
    /** AES-256-GCM IV (base64). Null when isSecret=false (content stored in plaintext). */
    contentIv: text('content_iv'),
    isSecret: integer('is_secret', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    projectPathUnique: uniqueIndex('idx_project_runtime_files_project_path').on(
      table.projectId,
      table.filePath
    ),
    userProjectIdx: index('idx_project_runtime_files_user_project').on(
      table.userId,
      table.projectId
    ),
  })
);

/** Additional same-installation GitHub repositories a project's workspace tokens
 *  may access (Codespaces-style "additional repository access"). The primary
 *  project repository is always included implicitly and is NOT stored here.
 *  Each row is verified (user∩app access) at add time and re-verified at every
 *  token mint. Workspace `/git-token` mints scope `repository_ids` to the primary
 *  repo plus all active rows here, so same-org submodules can be fetched. */
export const projectGithubRepositories = sqliteTable(
  'project_github_repositories',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Full repository name, e.g. "octocat/hello-world". */
    repository: text('repository').notNull(),
    /** GitHub numeric repo id captured at verification time (rename-stable). */
    githubRepoId: integer('github_repo_id').notNull(),
    /** GitHub GraphQL node id (nullable for legacy/edge cases). */
    githubRepoNodeId: text('github_repo_node_id'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    projectRepoUnique: uniqueIndex('idx_project_github_repos_project_repo').on(
      table.projectId,
      table.repository
    ),
    userProjectIdx: index('idx_project_github_repos_user_project').on(
      table.userId,
      table.projectId
    ),
  })
);

export const projectGitlabRepositories = sqliteTable(
  'project_gitlab_repositories',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    host: text('host').notNull(),
    gitlabProjectId: integer('gitlab_project_id').notNull(),
    pathWithNamespace: text('path_with_namespace').notNull(),
    webUrl: text('web_url'),
    httpUrlToRepo: text('http_url_to_repo').notNull(),
    defaultBranch: text('default_branch').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    projectUnique: uniqueIndex('idx_project_gitlab_repos_project').on(table.projectId),
    userHostProjectUnique: uniqueIndex('idx_project_gitlab_repos_user_host_project').on(
      table.userId,
      table.host,
      table.gitlabProjectId
    ),
    projectUserIdx: index('idx_project_gitlab_repos_project_user').on(
      table.projectId,
      table.userId
    ),
  })
);

// =============================================================================
// Project Deployment Credentials (GCP OIDC for Defang deployments)
// Note: This table stores GCP WIF configuration (project IDs, service account
// emails, pool IDs) — NOT encrypted tokens. The actual OIDC token exchange
// happens at deployment time using these references.
// =============================================================================
export const projectDeploymentCredentials = sqliteTable(
  'project_deployment_credentials',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull().default('gcp'), // Currently only 'gcp'
    gcpProjectId: text('gcp_project_id').notNull(),
    gcpProjectNumber: text('gcp_project_number').notNull(),
    serviceAccountEmail: text('service_account_email').notNull(),
    wifPoolId: text('wif_pool_id').notNull(),
    wifProviderId: text('wif_provider_id').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    projectUnique: uniqueIndex('idx_project_deployment_creds_project').on(
      table.projectId,
      table.provider
    ),
    userIdx: index('idx_project_deployment_creds_user').on(table.userId),
    gcpProjectNumberIdx: index('idx_project_deployment_creds_gcp_project_number').on(
      table.gcpProjectNumber
    ),
  })
);

// =============================================================================
// GCP Workload Identity Pool Index and Claims (migration 0262)
// `gcp_wif_pool_index`: which pool each stored cloud credential names, filled by the Worker on
// every ownership check (`apps/api/src/services/gcp-wif-pool-ownership.ts`). No secret material:
// `iv` identifies the indexed ciphertext generation, `pool_key` is `<projectNumber>/<poolId>` or
// NULL when the row names no workload identity pool. `gcp_wif_pool_claims`: the first owner of
// each pool, never released by credential deletion (an operator deletes the row to release it).
// The CHECK constraints live in the migration only.
// =============================================================================
export const gcpWifPoolIndex = sqliteTable(
  'gcp_wif_pool_index',
  {
    sourceTable: text('source_table').notNull(), // 'credentials' | 'platform_credentials' | 'cc_credentials'
    sourceId: text('source_id').notNull(),
    iv: text('iv').notNull(),
    ownerKind: text('owner_kind').notNull(), // 'user' | 'platform'
    ownerUserId: text('owner_user_id'),
    poolKey: text('pool_key'),
    unreadable: integer('unreadable').notNull().default(0),
    indexedAt: text('indexed_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.sourceTable, table.sourceId] }),
    poolIdx: index('idx_gcp_wif_pool_index_pool')
      .on(table.poolKey)
      .where(sql`pool_key IS NOT NULL`),
  })
);

/** Durable staging-only one-shot reset claims; also fence new workspace admission. */
export const disposableNodeRebootTests = sqliteTable('disposable_node_reboot_tests', {
  nodeId: text('node_id')
    .primaryKey()
    .references(() => nodes.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  workspaceId: text('workspace_id').notNull(),
  incarnation: text('incarnation').notNull(),
  instanceId: text('instance_id').notNull(),
  providerScope: text('provider_scope').notNull(),
  requestId: text('request_id').notNull(),
  requestedAt: text('requested_at').notNull(),
  deadlineAt: text('deadline_at').notNull(),
  beforeUptime: real('before_uptime').notNull(),
  ticket: text('ticket'),
  dispatchError: text('dispatch_error'),
  dispatchState: text('dispatch_state').notNull(),
});

export const gcpWifPoolClaims = sqliteTable('gcp_wif_pool_claims', {
  poolKey: text('pool_key').primaryKey(),
  ownerKind: text('owner_kind').notNull(), // 'user' | 'platform'
  ownerUserId: text('owner_user_id'),
  claimedAt: text('claimed_at').notNull(),
});

// =============================================================================
// Missions (Phase 2: Orchestration Primitives)
// =============================================================================
export const missions = sqliteTable(
  'missions',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    description: text('description'),
    status: text('status').notNull().default('planning'),
    /** Soft FK to tasks table. The root task that initiated this mission. */
    rootTaskId: text('root_task_id'),
    /** JSON-serialized MissionBudgetConfig. Enforcement comes in later phases. */
    budgetConfig: text('budget_config'),
    workflowPlanJson: text('workflow_plan_json'),
    workflowRequestKey: text('workflow_request_key'),
    workflowPlanFingerprint: text('workflow_plan_fingerprint'),
    workflowDeadlineAt: integer('workflow_deadline_at'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    projectIdIdx: index('idx_missions_project_id').on(table.projectId),
    projectStatusIdx: index('idx_missions_project_status').on(table.projectId, table.status),
    userIdIdx: index('idx_missions_user_id').on(table.userId),
  })
);

/** Durable step identity; tasks are created only when prerequisites succeed. */
export const missionSteps = sqliteTable(
  'mission_steps',
  {
    missionId: text('mission_id')
      .notNull()
      .references(() => missions.id, { onDelete: 'cascade' }),
    stepKey: text('step_key').notNull(),
    ordinal: integer('ordinal').notNull(),
    title: text('title').notNull(),
    instructions: text('instructions').notNull(),
    afterJson: text('after_json').notNull(),
    profileId: text('profile_id').notNull(),
    profileSnapshotJson: text('profile_snapshot_json').notNull(),
    state: text('state').notNull().default('waiting'),
    attemptId: text('attempt_id').notNull().unique(),
    taskId: text('task_id').notNull().unique(),
    sessionId: text('session_id').notNull().unique(),
    submissionJson: text('submission_json'),
    waitJson: text('wait_json'),
    waitRegistrationAt: integer('wait_registration_at'),
    waitSubscriptionId: text('wait_subscription_id'),
    waitListeningAt: integer('wait_listening_at'),
    waitTimeoutAt: integer('wait_timeout_at'),
    waitMatchedEventJson: text('wait_matched_event_json'),
    launchRetries: integer('launch_retries').notNull().default(0),
    nextAttemptAt: integer('next_attempt_at').notNull().default(0),
    resultJson: text('result_json'),
    reason: text('reason'),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.missionId, table.stepKey] }),
    taskIdx: index('idx_mission_steps_task').on(table.taskId),
  })
);
export const missionWorkflowEvents = sqliteTable(
  'mission_workflow_events',
  {
    id: text('id').primaryKey(),
    missionId: text('mission_id')
      .notNull()
      .references(() => missions.id, { onDelete: 'cascade' }),
    eventType: text('event_type').notNull(),
    eventPayloadJson: text('event_payload_json').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    runIdx: index('idx_mission_workflow_events_run').on(table.missionId, table.createdAt, table.id),
  })
);

// =============================================================================
// Tasks
// =============================================================================
export const tasks = sqliteTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Soft cross-store link to the ProjectData chat session backing this task. */
    chatSessionId: text('chat_session_id'),
    /** Soft link from a sleeping-session recovery task to the live task whose conversation it resumes. */
    recoverySourceTaskId: text('recovery_source_task_id'),
    /** Soft link from a superseded predecessor to the recovery task that took over its conversation. */
    supersededByTaskId: text('superseded_by_task_id'),
    /** Null for top-level tasks; set for agent-dispatched sub-tasks (dispatch depth > 0). No FK — parent may be in another project's scope. */
    parentTaskId: text('parent_task_id'),
    /** Null until a workspace is assigned during task execution. Set by TaskRunner DO. */
    workspaceId: text('workspace_id'),
    title: text('title').notNull(),
    description: text('description'),
    status: text('status').notNull().default('draft'),
    /**
     * 1 for an idea: a row filed as something to do that has not been handed to an agent.
     * Ideas keep their own status transitions (`operations/idea-transitions.ts`) and are the
     * only rows the Ideas list reads. Set at creation; dispatch paths leave it 0. Needed
     * because a done idea is `completed`, which is otherwise an ordinary finished task.
     */
    isIdea: integer('is_idea', { mode: 'boolean' }).notNull().default(false),
    /**
     * When a person last chose "Keep open" in answer to this idea's merged-pull-request
     * question. Only the idea's own Needs-you question reads it; a merge older than this is
     * settled, so the question does not come back.
     */
    ideaMergeAckAt: text('idea_merge_ack_at'),
    executionStep: text('execution_step'),
    priority: integer('priority').notNull().default(0),
    agentProfileHint: text('agent_profile_hint'),
    /** Optional skill selected for repeatable-work configuration. */
    skillId: text('skill_id'),
    /** Original skill hint/id requested by the caller. */
    skillHint: text('skill_hint'),
    /**
     * Account (`cc_configurations.id`) the person chose for this run, over the profile's.
     * NULL = resolve as usual. Read by `resolveSessionProfileCredentialContext` and
     * provider-limit admission; validated at submit (`validateRunAgentConfiguration`).
     */
    agentConfigurationId: text('agent_configuration_id'),
    /** Resolved dispatch run settings and explicit override field names; no credentials. */
    agentRunSettingsJson: text('agent_run_settings_json'),
    startedAt: text('started_at'),
    completedAt: text('completed_at'),
    terminalTransitionId: text('terminal_transition_id'),
    /** Neutral terminal lifecycle reason, independent of failure diagnostics. */
    terminalReason: text('terminal_reason'),
    errorMessage: text('error_message'),
    outputSummary: text('output_summary'),
    outputBranch: text('output_branch'),
    outputPrUrl: text('output_pr_url'),
    outputPrNumber: integer('output_pr_number'),
    outputCommitSha: text('output_commit_sha'),
    completionEvidence: text('completion_evidence'),
    finalizedAt: text('finalized_at'),
    /** Task execution mode. 'task' = push/PR/complete lifecycle. 'conversation' = human-controlled lifecycle. */
    taskMode: text('task_mode').notNull().default('task'),
    /** Dispatch depth for agent-spawned tasks. 0 = user-created, N = Nth generation agent dispatch. */
    dispatchDepth: integer('dispatch_depth').notNull().default(0),
    /** Node auto-provisioned for this task. set null on node delete so the task record survives cleanup. */
    autoProvisionedNodeId: text('auto_provisioned_node_id').references(() => nodes.id, {
      onDelete: 'set null',
    }),
    /** Warm-pool node claimed by this task until workspace activation or release. */
    claimedWarmNodeId: text('claimed_warm_node_id').references(() => nodes.id, {
      onDelete: 'set null',
    }),
    /** Fixed timestamp for the warm-pool claim. Cleanup may honor this only for a bounded placement window. */
    claimedWarmNodeAt: text('claimed_warm_node_at'),
    /** Source that created this task. 'user' = manual, 'cron'/'webhook'/'mcp' = automated. */
    connectorClientName: text('connector_client_name'),
    triggeredBy: text('triggered_by').notNull().default('user'),
    /** Soft FK to triggers table (null for user-created tasks). No DB constraint — trigger may be deleted independently. */
    triggerId: text('trigger_id'),
    /** Soft FK to trigger_executions table. No DB constraint — execution record may be cleaned up independently. */
    triggerExecutionId: text('trigger_execution_id'),
    /** Whether the agent credential came from the user or the platform. */
    agentCredentialSource: text('agent_credential_source').default('user'), // 'user' | 'project' | 'platform'
    /** User whose credential attribution is pinned for this task tree. */
    credentialAttributionUserId: text('credential_attribution_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    /** Project scope used when credentialAttributionSource is 'project'. */
    credentialAttributionProjectId: text('credential_attribution_project_id').references(
      () => projects.id,
      { onDelete: 'set null' }
    ),
    /** Root-pinned credential attribution source: 'user' | 'project' | 'platform'. */
    credentialAttributionSource: text('credential_attribution_source').default('user'),
    providerLimitWaitJson: text('provider_limit_wait_json'),
    credentialBlockedReason: text('credential_blocked_reason'),
    credentialBlockedAt: text('credential_blocked_at'),
    /** Null for standalone tasks; set when task belongs to a mission. Set null on mission delete. */
    missionId: text('mission_id').references(() => missions.id, { onDelete: 'set null' }),
    /**
     * Project event channel shared by a feature's coordinator and its descendants.
     * Inherited through dispatch; copied by retry and session recovery. Null = none.
     */
    coordinationChannel: text('coordination_channel'),
    /** Scheduler classification for mission tasks. Null for standalone tasks. */
    schedulerState: text('scheduler_state'),
    /** Resolved VM size for audit (e.g. 'small', 'medium', 'large'). */
    requestedVmSize: text('requested_vm_size'),
    /** Where the VM size came from (e.g. 'task', 'agent-profile', 'project', 'platform'). */
    requestedVmSizeSource: text('requested_vm_size_source'),
    /** VM size actually provisioned. Differs from requestedVmSize only when size-fallback descended on capacity exhaustion. Null until an auto-provisioned node succeeds at a smaller size. */
    provisionedVmSize: text('provisioned_vm_size'),
    /** JSON snapshot of ResourceRequirements as resolved from the precedence chain. */
    resourceRequirementsJson: text('resource_requirements_json'),
    /** Versioned persisted resource intent and resolved reservation plan. */
    resourceRequirementPlanJson: text('resource_requirement_plan_json'),
    /** Which level of the precedence chain provided the resource requirements. */
    resourceRequirementsSource: text('resource_requirements_source'),
    /** JSON snapshot of ResolvedResourceReservation (scheduler-facing units). */
    resolvedReservationJson: text('resolved_reservation_json'),
    /** JSON snapshot of PlacementExplanation (audit trail). */
    placementExplanationJson: text('placement_explanation_json'),
    ...capacityPlacementColumns(),
    /** Durable VM admission status mirrored for UI/API visibility. */
    admissionState: text('admission_state'),
    /** Durable VM admission/backpressure reason mirrored for UI/API visibility. */
    admissionReason: text('admission_reason'),
    /** Next admission retry/wakeup timestamp, if the task is waiting for capacity. */
    admissionNextRetryAt: text('admission_next_retry_at'),
    createdBy: text('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    deleteTriggerIdIdx: index('idx_delete_tasks_trigger_id').on(table.triggerId),
    deleteSkillIdIdx: index('idx_delete_tasks_skill_id').on(table.skillId),
    autoProvisionedNodeIdx: index('idx_tasks_auto_provisioned_node')
      .on(table.autoProvisionedNodeId)
      .where(sql`auto_provisioned_node_id is not null`),
    projectStatusPriorityUpdatedIdx: index('idx_tasks_project_status_priority_updated').on(
      table.projectId,
      table.status,
      table.priority,
      table.updatedAt
    ),
    // Inbox system error sweep (migration 0248): recently failed tasks.
    failedUpdatedIdx: index('idx_tasks_failed_updated')
      .on(table.updatedAt)
      .where(sql`status = 'failed'`),
    activeUpdatedIdIdx: index('idx_tasks_active_updated_id')
      .on(table.updatedAt, table.id)
      .where(sql`status IN ('queued', 'delegated', 'in_progress')`),
    recoveryScanUpdatedIdIdx: index('idx_tasks_recovery_scan_updated_id').on(
      table.updatedAt,
      table.id
    ).where(sql`status IN ('queued', 'delegated', 'in_progress')
        OR (status='sleeping' AND admission_state='provider_limit_recovery_pending')`),
    projectChatSessionIdx: index('idx_tasks_project_chat_session')
      .on(table.projectId, table.chatSessionId)
      .where(sql`chat_session_id IS NOT NULL`),
    projectCreatedAtIdx: index('idx_tasks_project_created_at').on(table.projectId, table.createdAt),
    /** Run receipt comparison with recent runs of the same skill or profile (migration 0252). */
    projectSkillCreatedIdx: index('idx_tasks_project_skill_created').on(
      table.projectId,
      table.skillId,
      table.createdAt
    ),
    projectProfileCreatedIdx: index('idx_tasks_project_profile_created').on(
      table.projectId,
      table.agentProfileHint,
      table.createdAt
    ),
    projectUserIdx: index('idx_tasks_project_user').on(table.projectId, table.userId),
    chatSessionIdUnique: uniqueIndex('idx_tasks_chat_session_id_unique')
      .on(table.chatSessionId)
      .where(sql`chat_session_id IS NOT NULL`),
    recoverySourceTaskIdx: index('idx_tasks_recovery_source_task_id')
      .on(table.recoverySourceTaskId)
      .where(sql`recovery_source_task_id IS NOT NULL`),
    supersededByTaskIdx: index('idx_tasks_superseded_by_task_id')
      .on(table.supersededByTaskId)
      .where(sql`superseded_by_task_id IS NOT NULL`),
    claimedWarmNodeUnique: uniqueIndex('idx_tasks_claimed_warm_node_unique')
      .on(table.claimedWarmNodeId)
      .where(
        sql`claimed_warm_node_id IS NOT NULL AND status NOT IN ('completed', 'failed', 'cancelled')`
      ),
    claimedWarmNodeAtIdx: index('idx_tasks_claimed_warm_node_at')
      .on(table.claimedWarmNodeId, table.claimedWarmNodeAt)
      .where(
        sql`claimed_warm_node_id IS NOT NULL AND status IN ('queued', 'delegated', 'in_progress')`
      ),
    // Supports the `WHERE workspace_id = ? AND status IN (...)` lookups on the
    // mass-outage recovery hot path (persistRuntimeRecoveryFailed) and other
    // workspace-scoped task queries. Partial: most tasks never bind a workspace.
    workspaceIdIdx: index('idx_tasks_workspace_id')
      .on(table.workspaceId)
      .where(sql`workspace_id IS NOT NULL`),
    triggerExecutionIdIdx: index('idx_tasks_trigger_execution_id')
      .on(table.triggerExecutionId)
      .where(sql`trigger_execution_id IS NOT NULL`),
    missionIdIdx: index('idx_tasks_mission_id')
      .on(table.missionId)
      .where(sql`mission_id IS NOT NULL`),
    // Team status walks descendants level by level (migration 0208).
    parentTaskIdIdx: index('idx_tasks_parent_task_id')
      .on(table.parentTaskId)
      .where(sql`parent_task_id IS NOT NULL`),
    // A coordination channel's roster of tasks (migration 0208).
    projectCoordinationChannelIdx: index('idx_tasks_project_coordination_channel')
      .on(table.projectId, table.coordinationChannel)
      .where(sql`coordination_channel IS NOT NULL`),
    providerLimitCredentialIdx: index('idx_tasks_provider_limit_credential').on(
      sql`json_extract(CASE WHEN json_valid(${table.providerLimitWaitJson}) THEN ${table.providerLimitWaitJson} ELSE '{}' END, '$.credentialKey')`,
      table.admissionState
    ),
    admissionStateIdx: index('idx_tasks_admission_state')
      .on(table.admissionState)
      .where(sql`admission_state IS NOT NULL`),
    capacityPoolIdx: index('idx_tasks_capacity_pool')
      .on(table.capacityPoolId)
      .where(sql`capacity_pool_id IS NOT NULL`),
    capacitySourceIdx: index('idx_tasks_capacity_source')
      .on(table.capacitySourceId)
      .where(sql`capacity_source_id IS NOT NULL`),
    capacityPoolCandidateIdx: index('idx_tasks_capacity_pool_candidate')
      .on(table.capacityPoolCandidateId)
      .where(sql`capacity_pool_candidate_id IS NOT NULL`),
    capacityPoolProjectIdx: index('idx_tasks_capacity_pool_project')
      .on(table.capacityPoolProjectId)
      .where(sql`capacity_pool_project_id IS NOT NULL`),
  })
);

/** Last observed GitHub PR state, scoped by project and repository. */
export const pullRequests = sqliteTable(
  'pull_requests',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    repository: text('repository').notNull(),
    number: integer('number').notNull(),
    url: text('url').notNull(),
    title: text('title'),
    state: text('state', { enum: ['open', 'closed', 'merged'] })
      .notNull()
      .default('open'),
    isDraft: integer('is_draft', { mode: 'boolean' }).notNull().default(false),
    headRef: text('head_ref'),
    headSha: text('head_sha'),
    baseRef: text('base_ref'),
    authorLogin: text('author_login'),
    mergedAt: text('merged_at'),
    closedAt: text('closed_at'),
    checksState: text('checks_state', { enum: ['pending', 'success', 'failure', 'neutral'] }),
    checksUpdatedAt: text('checks_updated_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    lastSyncedAt: text('last_synced_at'),
  },
  (table) => ({
    identity: uniqueIndex('idx_pull_requests_project_repo_number').on(
      table.projectId,
      table.repository,
      table.number
    ),
    head: index('idx_pull_requests_repository_head_sha').on(table.repository, table.headSha),
    projectHead: index('idx_pull_requests_project_repo_head_sha').on(
      table.projectId,
      table.repository,
      table.headSha
    ),
    /** The Project Overview's newest merged pull requests (migration 0249). */
    projectMerged: index('idx_pull_requests_project_state_merged').on(
      table.projectId,
      table.state,
      table.mergedAt
    ),
  })
);

/** Latest observation per logical GitHub check on a PR head commit. */
export const pullRequestChecks = sqliteTable(
  'pull_request_checks',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    repository: text('repository').notNull(),
    headSha: text('head_sha').notNull(),
    checkKey: text('check_key').notNull(),
    state: text('state', { enum: ['pending', 'success', 'failure', 'neutral'] }).notNull(),
    updatedAt: text('updated_at').notNull(),
    /** When this check first reported a failure on this commit; never cleared by a rerun (migration 0251). */
    firstFailedAt: text('first_failed_at'),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.projectId, table.repository, table.headSha, table.checkKey] }),
  })
);

/**
 * Every head commit SAM saw for a pull request (migration 0251), written by
 * `upsertPullRequestSnapshot`. `fromOpen` = this head came in GitHub's `pull_request.opened`
 * event, so it is the commit the pull request opened with. Insights reads it for "CI passed on
 * the first try"; old-head check deletes keep that commit's checks.
 */
export const pullRequestHeads = sqliteTable(
  'pull_request_heads',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    repository: text('repository').notNull(),
    prNumber: integer('pr_number').notNull(),
    headSha: text('head_sha').notNull(),
    firstSeenAt: text('first_seen_at').notNull(),
    fromOpen: integer('from_open', { mode: 'boolean' }).notNull().default(false),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.projectId, table.repository, table.prNumber, table.headSha],
    }),
    projectRepoHead: index('idx_pull_request_heads_project_repo_head').on(
      table.projectId,
      table.repository,
      table.headSha
    ),
  })
);

/**
 * One review request cycle per reviewer of a pull request (migration 0258), written by the GitHub
 * webhook ingest (`services/github-pull-request-reviews.ts`). Insights · People reads it for review
 * pickup time, per project only: `reviewerKey` exists to match a review to its request.
 */
export const pullRequestReviewRequests = sqliteTable(
  'pull_request_review_requests',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    repository: text('repository').notNull(),
    prNumber: integer('pr_number').notNull(),
    /** 'user' | 'team' */
    reviewerKind: text('reviewer_kind').notNull(),
    reviewerKey: text('reviewer_key').notNull(),
    requestedAt: text('requested_at').notNull(),
    firstReviewAt: text('first_review_at'),
    removedAt: text('removed_at'),
  },
  (table) => ({
    pk: primaryKey({
      columns: [
        table.projectId,
        table.repository,
        table.prNumber,
        table.reviewerKind,
        table.reviewerKey,
        table.requestedAt,
      ],
    }),
    projectRequested: index('idx_pull_request_review_requests_project_requested').on(
      table.projectId,
      table.requestedAt
    ),
  })
);

/** Per-installation hourly refresh budget and shared rate-limit backoff. */
export const pullRequestRefreshBudget = sqliteTable('pull_request_refresh_budget', {
  installationId: text('installation_id').primaryKey(),
  windowStart: integer('window_start').notNull(),
  used: integer('used').notNull().default(0),
  blockedUntil: integer('blocked_until').notNull().default(0),
});

/** Append-only PR ownership evidence; never grants merge or cleanup authority. */
export const taskPullRequestAssociations = sqliteTable(
  'task_pull_request_associations',
  {
    taskId: text('task_id').notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    prUrl: text('pr_url').notNull(),
    disposition: text('disposition', { enum: ['owned', 'held'] }).notNull(),
    reason: text('reason').notNull(),
    previousTaskId: text('previous_task_id'),
    recordedByUserId: text('recorded_by_user_id').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.taskId, table.prUrl] }),
    projectUrl: index('idx_task_pr_associations_project_url').on(table.projectId, table.prUrl),
  })
);

export const vmTaskAdmissions = sqliteTable(
  'vm_task_admissions',
  {
    taskId: text('task_id').primaryKey(),
    projectId: text('project_id').notNull(),
    userId: text('user_id').notNull(),
    provider: text('provider').notNull(),
    credentialDomainKey: text('credential_domain_key').notNull(),
    providerDomainKey: text('provider_domain_key').notNull(),
    scopeKey: text('scope_key').notNull(),
    requestedVmSize: text('requested_vm_size').notNull(),
    requestedVmLocation: text('requested_vm_location').notNull(),
    preferredNodeId: text('preferred_node_id'),
    state: text('state').notNull().default('queued'),
    reason: text('reason'),
    selectedNodeId: text('selected_node_id'),
    inflightNodeId: text('inflight_node_id'),
    fencingToken: integer('fencing_token'),
    attemptCount: integer('attempt_count').notNull().default(0),
    nextRetryAt: text('next_retry_at'),
    waitDeadlineAt: text('wait_deadline_at'),
    providerCategory: text('provider_category'),
    providerCode: text('provider_code'),
    providerStatusCode: integer('provider_status_code'),
    providerMessage: text('provider_message'),
    enqueuedAt: text('enqueued_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    claimedAt: text('claimed_at'),
    lastEvaluatedAt: text('last_evaluated_at'),
    completedAt: text('completed_at'),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    userStateRetryIdx: index('idx_vm_task_admissions_user_state_retry').on(
      table.userId,
      table.state,
      table.nextRetryAt
    ),
    scopeStateRetryIdx: index('idx_vm_task_admissions_scope_state_retry').on(
      table.scopeKey,
      table.state,
      table.nextRetryAt
    ),
    providerDomainStateRetryIdx: index('idx_vm_task_admissions_provider_domain_state_retry').on(
      table.providerDomainKey,
      table.state,
      table.nextRetryAt
    ),
    inflightNodeIdx: index('idx_vm_task_admissions_inflight_node')
      .on(table.inflightNodeId)
      .where(sql`inflight_node_id IS NOT NULL`),
  })
);

export const vmProvisioningLeases = sqliteTable(
  'vm_provisioning_leases',
  {
    scopeKey: text('scope_key').primaryKey(),
    ownerTaskId: text('owner_task_id').notNull(),
    fencingToken: integer('fencing_token').notNull().default(1),
    provider: text('provider').notNull(),
    credentialDomainKey: text('credential_domain_key').notNull(),
    providerDomainKey: text('provider_domain_key').notNull(),
    requestedVmSize: text('requested_vm_size').notNull(),
    inflightNodeId: text('inflight_node_id'),
    acquiredAt: text('acquired_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    heartbeatAt: text('heartbeat_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    expiresAt: text('expires_at').notNull(),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    ownerIdx: index('idx_vm_provisioning_leases_owner').on(table.ownerTaskId),
    expiresIdx: index('idx_vm_provisioning_leases_expires').on(table.expiresAt),
    inflightNodeIdx: index('idx_vm_provisioning_leases_inflight_node')
      .on(table.inflightNodeId)
      .where(sql`inflight_node_id IS NOT NULL`),
  })
);

export const vmProviderCapacityState = sqliteTable(
  'vm_provider_capacity_state',
  {
    providerDomainKey: text('provider_domain_key').primaryKey(),
    provider: text('provider').notNull(),
    credentialDomainKey: text('credential_domain_key').notNull(),
    state: text('state').notNull().default('ok'),
    reason: text('reason'),
    providerCategory: text('provider_category'),
    providerCode: text('provider_code'),
    providerStatusCode: integer('provider_status_code'),
    providerMessage: text('provider_message'),
    failureCount: integer('failure_count').notNull().default(0),
    retryAt: text('retry_at'),
    lastFailureAt: text('last_failure_at'),
    lastSuccessAt: text('last_success_at'),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    retryIdx: index('idx_vm_provider_capacity_state_retry').on(table.state, table.retryAt),
  })
);

export const taskDependencies = sqliteTable(
  'task_dependencies',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    dependsOnTaskId: text('depends_on_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    createdBy: text('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.taskId, table.dependsOnTaskId] }),
    dependsOnIdx: index('idx_task_dependencies_depends_on').on(table.dependsOnTaskId),
  })
);

export const taskStatusEvents = sqliteTable(
  'task_status_events',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    fromStatus: text('from_status'),
    toStatus: text('to_status').notNull(),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id'),
    reason: text('reason'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    taskCreatedAtIdx: index('idx_task_status_events_task_created_at').on(
      table.taskId,
      table.createdAt
    ),
  })
);

export const taskSubmissionCheckpoints = sqliteTable(
  'task_submission_checkpoints',
  {
    taskId: text('task_id')
      .primaryKey()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    chatSessionId: text('chat_session_id').notNull(),
    initialMessageId: text('initial_message_id').notNull(),
    initialStatusEventId: text('initial_status_event_id')
      .notNull()
      .references(() => taskStatusEvents.id, { onDelete: 'cascade' }),
    sourceKind: text('source_kind').notNull(),
    sourceId: text('source_id').notNull(),
    sourceExecutionId: text('source_execution_id').notNull(),
    triggeredBy: text('triggered_by').notNull(),
    intentFingerprint: text('intent_fingerprint').notNull(),
    acceptedSnapshotJson: text('accepted_snapshot_json').notNull(),
    branchName: text('branch_name').notNull(),
    taskTitle: text('task_title').notNull(),
    checkpointState: text('checkpoint_state').notNull().default('d1_committed'),
    projectDataCommittedAt: text('project_data_committed_at'),
    runnerStartAttemptedAt: text('runner_start_attempted_at'),
    runnerStartedAt: text('runner_started_at'),
    terminalObservedAt: text('terminal_observed_at'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    chatSessionIdUnique: uniqueIndex('idx_task_submission_checkpoints_chat_session').on(
      table.chatSessionId
    ),
    initialMessageIdUnique: uniqueIndex('idx_task_submission_checkpoints_initial_message').on(
      table.initialMessageId
    ),
    initialStatusEventIdUnique: uniqueIndex(
      'idx_task_submission_checkpoints_initial_status_event'
    ).on(table.initialStatusEventId),
    sourceUnique: uniqueIndex('idx_task_submission_checkpoints_source').on(
      table.projectId,
      table.sourceKind,
      table.sourceId,
      table.sourceExecutionId
    ),
    stateIdx: index('idx_task_submission_checkpoints_state').on(
      table.checkpointState,
      table.updatedAt
    ),
  })
);

export const reservedTaskSessionRevocations = sqliteTable(
  'reserved_task_session_revocations',
  {
    projectId: text('project_id').notNull(),
    chatSessionId: text('chat_session_id').notNull(),
    taskId: text('task_id').notNull(),
    reason: text('reason').notNull(),
    source: text('source').notNull(),
    revokedAt: text('revoked_at').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.projectId, table.chatSessionId] }),
    taskIdx: index('idx_reserved_task_session_revocations_task').on(table.taskId),
  })
);

// =============================================================================
// Nodes
// =============================================================================
export const nodeHealthEvents = sqliteTable(
  'node_health_events',
  {
    id: text('id').primaryKey(),
    nodeId: text('node_id').notNull(),
    episodeStartedAt: text('episode_started_at').notNull(),
    event: text('event').notNull(),
    reason: text('reason').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    episodeEventIdx: uniqueIndex('idx_node_health_events_episode_event').on(
      table.nodeId,
      table.episodeStartedAt,
      table.event,
      table.reason
    ),
    nodeCreatedIdx: index('idx_node_health_events_node_created').on(table.nodeId, table.createdAt),
  })
);

/** One row per keep/kill decision about a node. No FK: rows outlive the node row. */
export const nodeLifecycleDecisions = sqliteTable(
  'node_lifecycle_decisions',
  {
    id: text('id').primaryKey(),
    nodeId: text('node_id').notNull(),
    source: text('source').notNull(),
    decision: text('decision').notNull(),
    reason: text('reason'),
    workspaceCount: integer('workspace_count'),
    detailJson: text('detail_json'),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    nodeCreatedIdx: index('idx_node_lifecycle_decisions_node_created').on(
      table.nodeId,
      table.createdAt
    ),
    createdIdx: index('idx_node_lifecycle_decisions_created').on(table.createdAt),
  })
);

/** Black box recorder index; the gzipped capture lives in R2 at `r2Key`. No FK: outlives the node. */
export const nodeLogCaptures = sqliteTable(
  'node_log_captures',
  {
    id: text('id').primaryKey(),
    nodeId: text('node_id').notNull(),
    userId: text('user_id').notNull(),
    captureTrigger: text('capture_trigger').notNull(),
    status: text('status').notNull(),
    r2Key: text('r2_key'),
    sourcesJson: text('sources_json'),
    entryCount: integer('entry_count').notNull().default(0),
    rawBytes: integer('raw_bytes').notNull().default(0),
    storedBytes: integer('stored_bytes').notNull().default(0),
    error: text('error'),
    durationMs: integer('duration_ms'),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at').notNull(),
  },
  (table) => ({
    nodeCreatedIdx: index('idx_node_log_captures_node_created').on(table.nodeId, table.createdAt),
    expiresIdx: index('idx_node_log_captures_expires').on(table.expiresAt),
  })
);

/** Per-step sleep/wake trace from the VM agent; bounded per chat and by age. */
export const sessionSnapshotTraces = sqliteTable(
  'session_snapshot_traces',
  {
    id: text('id').primaryKey(),
    chatSessionId: text('chat_session_id').notNull(),
    projectId: text('project_id'),
    workspaceId: text('workspace_id').notNull(),
    nodeId: text('node_id'),
    operation: text('operation').notNull(),
    outcome: text('outcome').notNull(),
    failedPhase: text('failed_phase'),
    phasesJson: text('phases_json').notNull(),
    errorTail: text('error_tail'),
    totalMs: integer('total_ms').notNull().default(0),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    chatCreatedIdx: index('idx_session_snapshot_traces_chat_created').on(
      table.chatSessionId,
      table.createdAt
    ),
    createdIdx: index('idx_session_snapshot_traces_created').on(table.createdAt),
  })
);

/** Server-side approval record for one Operations action; executed at most once (0221). */
export const operationsActionApprovals = sqliteTable(
  'operations_action_approvals',
  {
    id: text('id').primaryKey(),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    reason: text('reason').notNull(),
    evidenceSummary: text('evidence_summary'),
    targetSummaryJson: text('target_summary_json'),
    requestingProjectId: text('requesting_project_id').notNull(),
    requestingTaskId: text('requesting_task_id').notNull(),
    requestingAuthorityTaskId: text('requesting_authority_task_id').notNull(),
    requestingSessionId: text('requesting_session_id'),
    requesterUserId: text('requester_user_id').notNull(),
    status: text('status').notNull(),
    autoApproved: integer('auto_approved').notNull().default(0),
    expiresAt: text('expires_at').notNull(),
    decidedBy: text('decided_by'),
    decidedAt: text('decided_at'),
    decisionNote: text('decision_note'),
    executedAt: text('executed_at'),
    executionResultJson: text('execution_result_json'),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    statusCreatedIdx: index('idx_operations_action_approvals_status_created').on(
      table.status,
      table.createdAt
    ),
    taskIdx: index('idx_operations_action_approvals_task').on(
      table.requestingTaskId,
      table.createdAt
    ),
    createdIdx: index('idx_operations_action_approvals_created').on(table.createdAt),
  })
);

/**
 * A person's own machine joining a compute pool. One row per single-use join code; once used it is
 * the machine's credential record. The machine itself is a `nodes` row of class `user-owned`.
 */
export const machineEnrollments = sqliteTable(
  'machine_enrollments',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** Whose pool the code is for. After joining, the node's own pool columns count. */
    poolScope: text('pool_scope').notNull(),
    poolProjectId: text('pool_project_id').references(() => projects.id, { onDelete: 'set null' }),
    /** SHA-256 of the join code. The code is shown once and never stored. */
    codeHash: text('code_hash').notNull().unique(),
    expiresAt: text('expires_at').notNull(),
    /** The install that used the code. Only it may retry with the same code. */
    installId: text('install_id'),
    nodeId: text('node_id')
      .unique()
      .references((): AnySQLiteColumn => nodes.id, { onDelete: 'cascade' }),
    /** SHA-256 of the machine's lasting key, which only buys fresh node callback tokens. */
    machineKeyHash: text('machine_key_hash'),
    factsJson: text('facts_json'),
    /** What the machine last said about its owner's tools (migration 0284). */
    toolsJson: text('tools_json'),
    /** What the machine last said about its lock (migration 0285). The machine has the keys. */
    lockJson: text('lock_json'),
    /** A new passkey on its way from the browser to the machine. */
    lockSetupJson: text('lock_setup_json'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => ({
    userIdx: index('idx_machine_enrollments_user').on(table.userId, table.createdAt),
    poolProjectIdx: index('idx_machine_enrollments_pool_project').on(table.poolProjectId),
  })
);

/** Updates of a tool on a person's own machine, each confirmed with a second factor (0284). */
export const machineToolUpdates = sqliteTable(
  'machine_tool_updates',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    nodeId: text('node_id').references((): AnySQLiteColumn => nodes.id, { onDelete: 'set null' }),
    machineName: text('machine_name').notNull(),
    /** A name from the list built into the program on the machine. Never a command. */
    tool: text('tool').notNull(),
    status: text('status').notNull(),
    /** Session and moment of the second factor. One confirmation starts one update. */
    confirmation: text('confirmation').notNull().unique(),
    /** For a machine with a lock: what its passkey signed for this update. */
    signatureJson: text('signature_json'),
    fromVersion: text('from_version'),
    toVersion: text('to_version'),
    problem: text('problem'),
    packagesJson: text('packages_json'),
    requestedAt: text('requested_at').notNull(),
    expiresAt: text('expires_at').notNull(),
    startedAt: text('started_at'),
    finishedAt: text('finished_at'),
  },
  (table) => ({
    nodeIdx: index('idx_machine_tool_updates_node').on(table.nodeId, table.requestedAt),
    userIdx: index('idx_machine_tool_updates_user').on(table.userId, table.requestedAt),
    openIdx: uniqueIndex('idx_machine_tool_updates_open')
      .on(table.nodeId)
      .where(sql`status IN ('requested', 'running')`),
  })
);

export const nodes = sqliteTable(
  'nodes',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    status: text('status').notNull().default('pending'),
    vmSize: text('vm_size').notNull().default('medium'),
    vmLocation: text('vm_location').notNull().default('nbg1'),
    cloudProvider: text('cloud_provider'),
    providerInstanceId: text('provider_instance_id'),
    /** One create attempt's own clock; a heartbeat/retry never advances it. */
    providerCreateStartedAt: text('provider_create_started_at'),
    /** NULL after a start means the create may still be in flight (including a crashed owner). */
    providerCreateSettledAt: text('provider_create_settled_at'),
    observedProviderInstanceType: text('observed_provider_instance_type'),
    observedProviderInstanceVcpuCount: integer('observed_provider_instance_vcpu_count'),
    observedProviderInstanceMemoryMb: integer('observed_provider_instance_memory_mb'),
    observedProviderInstanceDiskGb: integer('observed_provider_instance_disk_gb'),
    observedHardwareJson: text('observed_hardware_json'),
    observedHardwareSource: text('observed_hardware_source'),
    ipAddress: text('ip_address'),
    backendDnsRecordId: text('backend_dns_record_id'),
    lastHeartbeatAt: text('last_heartbeat_at'),
    /** ISO-8601 timestamp from VM agent /ready after system provisioning completes. */
    agentReadyAt: text('agent_ready_at'),
    /** Build identity reported by the VM agent. Used to drain incompatible rollout generations. */
    agentVersion: text('agent_version'),
    healthStatus: text('health_status').notNull().default('unhealthy'),
    heartbeatStaleAfterSeconds: integer('heartbeat_stale_after_seconds').notNull().default(180),
    lastMetrics: text('last_metrics'),
    /** ISO-8601 timestamp when node entered warm pool. Null if node is not warm. Used by NodeLifecycle DO for timeout. */
    warmSince: text('warm_since'),
    /**
     * 'user' = provisioned with user's own credential; 'platform' = provisioned with platform
     * credential; 'self-hosted' = user-owned (BYO) node SAM provisioned nothing for ($0 compute).
     */
    credentialSource: text('credential_source').default('user'),
    /** User whose credential attribution was used to provision this node. */
    credentialAttributionUserId: text('credential_attribution_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    /** Project scope used when credentialAttributionSource is 'project'. */
    credentialAttributionProjectId: text('credential_attribution_project_id').references(
      () => projects.id,
      { onDelete: 'set null' }
    ),
    /** Credential attribution source used at node creation: 'user' | 'project' | 'platform'. */
    credentialAttributionSource: text('credential_attribution_source').default('user'),
    ...capacityPlacementColumns(),
    /** JSON snapshot of PlacementExplanation for node-level provisioning audit. */
    placementExplanationJson: text('placement_explanation_json'),
    offboardingStatus: text('offboarding_status'),
    offboardingBlockedReason: text('offboarding_blocked_reason'),
    offboardingBlockedAt: text('offboarding_blocked_at'),
    /** 'workspace' = ephemeral task/dev node (default); 'deployment' = long-lived app-hosting node. */
    nodeRole: text('node_role').notNull().default('workspace'),
    /** 'shared' = eligible for multi-tenant placement; 'exclusive' = one deployment environment only. */
    nodeMode: text('node_mode').notNull().default('shared'),
    /** Runtime substrate: 'vm' (default) or 'cf-container' for the Sandbox spike. */
    runtime: text('runtime').notNull().default('vm'),
    /**
     * Ownership/lifecycle class: 'managed' (default, SAM-provisioned) or 'user-owned' (BYO
     * enrolled machine). Drives lifecycle guards, billing, quota, and UI. Orthogonal to `runtime`.
     */
    nodeClass: text('node_class').notNull().default('managed'),
    /** Server-written task provisioning provenance retained after a placement fallback releases ownership. */
    taskProvisioned: integer('task_provisioned', { mode: 'boolean' }).notNull().default(false),
    /** Reachability transport: 'vm-public-dns' | 'cloudflare-tunnel'. Null for implicit transport. */
    transport: text('transport'),
    /**
     * Docker daemon this machine runs workspaces on, chosen at creation (migration 0286): null is
     * the root daemon, 'rootless' a daemon owned by an ordinary machine user.
     */
    dockerMode: text('docker_mode'),
    /** Docker mode the machine's agent last reported ('root' | 'rootless'); null before any report. */
    dockerModeApplied: text('docker_mode_applied'),
    /** Why the agent could not run the recorded Docker mode safely, as it last reported. */
    dockerModeProblem: text('docker_mode_problem'),
    /** Cloudflare Tunnel UUID for tunnel-transport nodes (user-owned or managed). Null otherwise. */
    tunnelId: text('tunnel_id'),
    /** Cloudflare Tunnel name for tunnel-transport nodes (user-owned or managed). Null otherwise. */
    tunnelName: text('tunnel_name'),
    errorMessage: text('error_message'),
    /** Durable runtime absence proof; cleared before any provider create request. */
    runtimeTerminationConfirmedAt: text('runtime_termination_confirmed_at'),
    /**
     * Equals runtimeTerminationConfirmedAt when that proof came from the owner's
     * attestation rather than SAM's strict deletion (`isOwnerAttestedTermination`).
     */
    runtimeTerminationAttestedAt: text('runtime_termination_attested_at'),
    /** Server-written identity rotated whenever the runtime behind this node row is replaced. */
    runtimeIncarnationId: text('runtime_incarnation_id'),
    /**
     * Credential generation embedded in this node's callback JWTs. Rotated with
     * `runtimeIncarnationId` when an Instant runtime is replaced; NULL until first rotated.
     */
    callbackGeneration: text('callback_generation'),
    /**
     * SHA-256 fingerprint of the encrypted provider credential used for this runtime. The
     * fingerprint is pinned before provider I/O so strict deletion cannot follow a mutable
     * credential row into a different provider account.
     */
    placementCredentialFingerprint: text('placement_credential_fingerprint'),
    /** Candidate-page escape after cleanup failure; ISO-8601 UTC timestamp. */
    cleanupBackoffUntil: text('cleanup_backoff_until'),
    cleanupBlockedSince: text('cleanup_blocked_since'),
    cleanupBlockedReason: text('cleanup_blocked_reason'),
    cleanupBlockedAlertedAt: text('cleanup_blocked_alerted_at'),
    cleanupRetirementSourcesJson: text('cleanup_retirement_sources_json'),
    /**
     * Write-ahead record of a provider deletion started without waiting for it (two-phase
     * deletion). Set before the DELETE is sent; never re-stamped while set; cleared with the
     * termination proof or when the provider shows the delete never arrived or failed.
     */
    providerDeletionRequestedAt: text('provider_deletion_requested_at'),
    /** `{ ticket, providerInstanceId, runtimeIncarnationId }`; see `node-provider-deletion.ts`. */
    providerDeletionJson: text('provider_deletion_json'),
    /**
     * Provider-existence reconciliation of running deployment nodes (migration 0267,
     * `apps/api/src/services/deployment-node-provider-existence.ts`). `providerExistenceCheckedAt`
     * schedules the next probe and has one writer, that sweep. `providerAbsenceObservedAt` is the
     * first definitive provider "not found" for `providerAbsenceInstanceId` through the pinned
     * placement credential; a second one a confirmation interval later releases the node.
     */
    providerExistenceCheckedAt: text('provider_existence_checked_at'),
    providerAbsenceObservedAt: text('provider_absence_observed_at'),
    providerAbsenceInstanceId: text('provider_absence_instance_id'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    userIdIdx: index('idx_nodes_user_id').on(table.userId),
    runtimeIdx: index('idx_nodes_runtime').on(table.runtime),
    nodeClassIdx: index('idx_nodes_node_class').on(table.nodeClass),
    capacityPoolIdx: index('idx_nodes_capacity_pool')
      .on(table.capacityPoolId)
      .where(sql`capacity_pool_id IS NOT NULL`),
    capacityPoolUserStatusIdx: index('idx_nodes_capacity_pool_user_status')
      .on(table.capacityPoolId, table.userId, table.status)
      .where(sql`capacity_pool_id IS NOT NULL`),
    capacitySourceIdx: index('idx_nodes_capacity_source')
      .on(table.capacitySourceId)
      .where(sql`capacity_source_id IS NOT NULL`),
    capacityPoolCandidateIdx: index('idx_nodes_capacity_pool_candidate')
      .on(table.capacityPoolCandidateId)
      .where(sql`capacity_pool_candidate_id IS NOT NULL`),
    capacityPoolProjectIdx: index('idx_nodes_capacity_pool_project')
      .on(table.capacityPoolProjectId)
      .where(sql`capacity_pool_project_id IS NOT NULL`),
    /** Provider-existence sweep candidates (migration 0268). */
    deploymentExistenceDueIdx: index('idx_nodes_deployment_existence_due')
      .on(table.providerExistenceCheckedAt)
      .where(
        sql`node_role = 'deployment' AND node_class = 'managed' AND runtime = 'vm' AND status = 'running' AND provider_instance_id IS NOT NULL`
      ),
  })
);

/**
 * Managed-node Cloudflare Tunnel ownership journal (migration 0230). One row per node runtime
 * incarnation that SAM gave a named tunnel. Written before any Cloudflare or provider mutation
 * and kept until Cloudflare confirms deletion. `nodeId` deliberately has no FK: node rows can be
 * hard-deleted while the tunnel/DNS identity still needs cleanup. See services/node-tunnel-*.ts.
 */
export const nodeCloudflareTunnels = sqliteTable(
  'node_cloudflare_tunnels',
  {
    id: text('id').primaryKey(),
    nodeId: text('node_id').notNull(),
    userId: text('user_id').notNull(),
    runtimeIncarnationId: text('runtime_incarnation_id').notNull(),
    accountId: text('account_id').notNull(),
    zoneId: text('zone_id').notNull(),
    tunnelName: text('tunnel_name').notNull(),
    tunnelId: text('tunnel_id'),
    hostname: text('hostname').notNull(),
    dnsRecordId: text('dns_record_id'),
    /** 'provisioning' | 'active' | 'cleanup_pending' | 'cleaned' */
    status: text('status').notNull().default('provisioning'),
    cleanupReason: text('cleanup_reason'),
    cleanupAttempts: integer('cleanup_attempts').notNull().default(0),
    pendingCreateCount: integer('pending_create_count').notNull().default(0),
    /** Latest unobserved create POST; bounds how long a pending count blocks cleanup. */
    pendingCreateLastAt: text('pending_create_last_at'),
    cleanupNextAttemptAt: text('cleanup_next_attempt_at'),
    lastError: text('last_error'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    cleanedAt: text('cleaned_at'),
  },
  (table) => ({
    incarnationUnique: uniqueIndex('idx_node_cloudflare_tunnels_incarnation').on(
      table.nodeId,
      table.runtimeIncarnationId
    ),
    nameUnique: uniqueIndex('idx_node_cloudflare_tunnels_name').on(table.tunnelName),
    cleanupDueIdx: index('idx_node_cloudflare_tunnels_cleanup_due').on(
      table.status,
      table.cleanupNextAttemptAt
    ),
    nodeIdx: index('idx_node_cloudflare_tunnels_node').on(table.nodeId),
  })
);

// =============================================================================
// Workspaces
// =============================================================================
export const workspaces = sqliteTable(
  'workspaces',
  {
    id: text('id').primaryKey(),
    /** Null when node is destroyed; workspace record preserved for history. set null on node delete. */
    nodeId: text('node_id').references(() => nodes.id, { onDelete: 'set null' }),
    /** Null only after the project is deleted: DELETE /api/projects/:id detaches its workspaces to keep their history. Nothing re-adopts them. */
    projectId: text('project_id').references(() => projects.id, { onDelete: 'set null' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Null for workspaces not linked to a GitHub installation. No onDelete — installation removal doesn't affect workspaces. */
    installationId: text('installation_id').references(() => githubInstallations.id),
    displayName: text('display_name'),
    normalizedDisplayName: text('normalized_display_name'),
    name: text('name').notNull(),
    repository: text('repository').notNull(),
    branch: text('branch').notNull().default('main'),
    status: text('status').notNull().default('pending'),
    vmSize: text('vm_size').notNull(),
    vmLocation: text('vm_location').notNull(),
    workspaceProfile: text('workspace_profile').default(DEFAULT_WORKSPACE_PROFILE),
    /** Selected devcontainer config name. null = auto-discover default. */
    devcontainerConfigName: text('devcontainer_config_name'),
    hetznerServerId: text('hetzner_server_id'),
    vmIp: text('vm_ip'),
    dnsRecordId: text('dns_record_id'),
    lastActivityAt: text('last_activity_at'),
    /** Soft FK to ProjectData DO session (not a D1 table). Null until a chat session binds to this workspace. */
    chatSessionId: text('chat_session_id'),
    portsPublicEnabled: integer('ports_public_enabled', { mode: 'boolean' })
      .notNull()
      .default(false),
    errorMessage: text('error_message'),
    /** Set only after VM-agent absence/success or strict node-runtime termination proof. */
    runtimeDeletionConfirmedAt: text('runtime_deletion_confirmed_at'),
    /** Proof classifier paired with runtimeDeletionConfirmedAt. */
    runtimeDeletionProof: text('runtime_deletion_proof'),
    /** Rotated for runtime recreation; stale eviction callbacks cannot affect its successor. */
    evictionGeneration: text('eviction_generation'),
    /**
     * Credential generation embedded in this workspace's callback JWTs and MCP tokens.
     * Rotated whenever the same workspace ID is reactivated under a new runtime (VM
     * restart/rebuild, Instant recovery); NULL until first rotated.
     */
    callbackGeneration: text('callback_generation'),
    /** Restart may reserve capacity only after serialized eviction cleanup completes. */
    evictionFinalizedAt: text('eviction_finalized_at'),
    /** VM Stop acknowledged; explicit Stop can retry internal cleanup without stopping again. */
    stopRuntimeConfirmedAt: text('stop_runtime_confirmed_at'),
    /**
     * Preservation receipt for this runtime generation (JSON, `workspace-preservation-receipt.ts`).
     * Survives the successor rewriting the per-chat snapshot row.
     */
    preservationReceiptJson: text('preservation_receipt_json'),
    dispatchedAt: text('dispatched_at'),
    /** When the current attempt entered 'creating' (`workspace-creating-deadline.ts`). */
    creatingStartedAt: text('creating_started_at'),
    /** When the VM agent started provisioning the current attempt (took the build slot, or at once for a lightweight setup); first write wins. */
    buildStartedAt: text('build_started_at'),
    /** Agent profile ID used for this workspace's task — drives GitHub CLI policy enforcement. */
    agentProfileHint: text('agent_profile_hint'),
    /** JSON snapshot of ResourceRequirements for audit. */
    resourceRequirementsJson: text('resource_requirements_json'),
    /** JSON snapshot of ResolvedResourceReservation for audit. */
    resolvedReservationJson: text('resolved_reservation_json'),
    /** JSON snapshot of PlacementExplanation for audit. */
    placementExplanationJson: text('placement_explanation_json'),
    ...capacityPlacementColumns(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    userIdIdx: index('idx_workspaces_user_id').on(table.userId),
    nodeIdIdx: index('idx_workspaces_node_id').on(table.nodeId),
    projectIdIdx: index('idx_workspaces_project_id').on(table.projectId),
    nodeProjectStatusIdx: index('idx_workspaces_node_project_status').on(
      table.nodeId,
      table.projectId,
      table.status,
      table.id
    ),
    nodeDisplayNameUnique: uniqueIndex('idx_workspaces_node_display_name_unique')
      .on(table.nodeId, table.normalizedDisplayName)
      .where(sql`node_id is not null and normalized_display_name is not null`),
    // Compound indexes for filtered listing queries (P2 fix).
    userStatusIdx: index('idx_workspaces_user_status').on(table.userId, table.status),
    userProjectStatusIdx: index('idx_workspaces_user_project_status').on(
      table.userId,
      table.projectId,
      table.status
    ),
    nodeStatusIdx: index('idx_workspaces_node_status').on(table.nodeId, table.status),
    statusUpdatedNodeIdx: index('idx_workspaces_status_updated_node').on(
      table.status,
      table.updatedAt,
      table.nodeId
    ),
    chatSessionIdUnique: uniqueIndex('idx_workspaces_chat_session_id_unique')
      .on(table.chatSessionId)
      .where(sql`chat_session_id IS NOT NULL`),
    capacityPoolIdx: index('idx_workspaces_capacity_pool')
      .on(table.capacityPoolId)
      .where(sql`capacity_pool_id IS NOT NULL`),
    capacitySourceIdx: index('idx_workspaces_capacity_source')
      .on(table.capacitySourceId)
      .where(sql`capacity_source_id IS NOT NULL`),
    capacityPoolCandidateIdx: index('idx_workspaces_capacity_pool_candidate')
      .on(table.capacityPoolCandidateId)
      .where(sql`capacity_pool_candidate_id IS NOT NULL`),
    capacityPoolProjectIdx: index('idx_workspaces_capacity_pool_project')
      .on(table.capacityPoolProjectId)
      .where(sql`capacity_pool_project_id IS NOT NULL`),
  })
);

/** Atomic throttle claims for payload-free callbacks observed during deletion quarantine. */
export const workspaceCallbackSignalClaims = sqliteTable(
  'workspace_callback_signal_claims',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    callbackKind: text('callback_kind').notNull(),
    expiresAt: text('expires_at').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.workspaceId, table.callbackKind] }),
    expiresAtIdx: index('idx_workspace_callback_signal_claims_expires_at').on(table.expiresAt),
  })
);

// =============================================================================
// Workspace Resource History
// =============================================================================
export const workspaceResourceSummaries = sqliteTable(
  'workspace_resource_summaries',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    sessionId: text('session_id'),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    nodeId: text('node_id').references(() => nodes.id, { onDelete: 'set null' }),
    agentProfileId: text('agent_profile_id').references(() => agentProfiles.id, {
      onDelete: 'set null',
    }),
    skillId: text('skill_id').references(() => skills.id, { onDelete: 'set null' }),
    agentType: text('agent_type'),
    runtime: text('runtime').notNull().default('vm'),
    sourceVersion: integer('source_version').notNull(),
    startedAt: integer('started_at').notNull(),
    endedAt: integer('ended_at').notNull(),
    sampleCount: integer('sample_count').notNull(),
    gapCount: integer('gap_count').notNull().default(0),
    cpuMeanMillis: real('cpu_mean_millis'),
    cpuPeakMillis: real('cpu_peak_millis'),
    memoryMeanBytes: integer('memory_mean_bytes'),
    memoryPeakBytes: integer('memory_peak_bytes'),
    memoryKernelPeakBytes: integer('memory_kernel_peak_bytes'),
    memoryWorkingSetMeanBytes: integer('memory_working_set_mean_bytes'),
    memoryWorkingSetPeakBytes: integer('memory_working_set_peak_bytes'),
    memoryWorkingSetSampleCount: integer('memory_working_set_sample_count').notNull().default(0),
    ioReadBytes: integer('io_read_bytes'),
    ioWriteBytes: integer('io_write_bytes'),
    oomCount: integer('oom_count').notNull().default(0),
    toolSpanCount: integer('tool_span_count').notNull().default(0),
    completenessJson: text('completeness_json').notNull(),
    summaryJson: text('summary_json').notNull(),
    firstChunkId: text('first_chunk_id'),
    latestChunkId: text('latest_chunk_id'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    deleteSkillIdIdx: index('idx_delete_workspace_resource_summaries_skill_id').on(table.skillId),
    deleteAgentProfileIdIdx: index('idx_delete_workspace_resource_summaries_agent_profile_id').on(
      table.agentProfileId
    ),
    taskIdx: index('idx_workspace_resource_summaries_task').on(table.taskId),
    projectSessionIdx: index('idx_workspace_resource_summaries_project_session').on(
      table.projectId,
      table.sessionId,
      table.endedAt
    ),
    projectWorkspaceIdx: index('idx_workspace_resource_summaries_project_workspace').on(
      table.projectId,
      table.workspaceId,
      table.endedAt
    ),
    projectTaskIdx: index('idx_workspace_resource_summaries_project_task').on(
      table.projectId,
      table.taskId,
      table.endedAt
    ),
  })
);

/**
 * Shadow memory predictions made at dispatch, one row per task and predictor (migration 0279).
 * Compared later with `workspaceResourceSummaries`; nothing decides anything from them. No column
 * may hold the title or prompt.
 */
export const taskMemoryPredictions = sqliteTable(
  'task_memory_predictions',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    predictor: text('predictor').notNull(),
    pUpTo1Gb: real('p_up_to_1gb').notNull(),
    p1To2Gb: real('p_1_to_2gb').notNull(),
    p2To4Gb: real('p_2_to_4gb').notNull(),
    p4To8Gb: real('p_4_to_8gb').notNull(),
    pOver8Gb: real('p_over_8gb').notNull(),
    sampleCount: integer('sample_count'),
    isSubtask: integer('is_subtask', { mode: 'boolean' }).notNull(),
    requestedMemoryMb: integer('requested_memory_mb'),
    requestedMemorySource: text('requested_memory_source'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.taskId, table.predictor] }),
    createdIdx: index('idx_task_memory_predictions_created').on(table.createdAt),
  })
);

export type WorkspaceResourceSummaryRow = typeof workspaceResourceSummaries.$inferSelect;

export const workspaceResourceChunks = sqliteTable(
  'workspace_resource_chunks',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    summaryId: text('summary_id').references(() => workspaceResourceSummaries.id, {
      onDelete: 'set null',
    }),
    sessionId: text('session_id'),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    nodeId: text('node_id').references(() => nodes.id, { onDelete: 'set null' }),
    chunkSequence: integer('chunk_sequence').notNull(),
    sourceVersion: integer('source_version').notNull(),
    r2Key: text('r2_key').notNull().unique(),
    storageFormat: text('storage_format').notNull(),
    compressedBytes: integer('compressed_bytes').notNull(),
    uncompressedBytes: integer('uncompressed_bytes').notNull(),
    sha256: text('sha256').notNull(),
    startedAt: integer('started_at').notNull(),
    endedAt: integer('ended_at').notNull(),
    sampleCount: integer('sample_count').notNull(),
    gapCount: integer('gap_count').notNull().default(0),
    toolSpanCount: integer('tool_span_count').notNull().default(0),
    completenessJson: text('completeness_json').notNull(),
    summaryJson: text('summary_json').notNull(),
    /** Per-minute rollup computed on upload; NULL for chunks uploaded before migration 0177. */
    rollupJson: text('rollup_json'),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    uploadedByNodeId: text('uploaded_by_node_id'),
  },
  (table) => ({
    deleteSummaryIdIdx: index('idx_delete_workspace_resource_chunks_summary_id').on(
      table.summaryId
    ),
    taskIdx: index('idx_workspace_resource_chunks_task').on(table.taskId),
    identityIdx: index('idx_workspace_resource_chunks_identity').on(
      table.projectId,
      table.workspaceId,
      table.sessionId,
      table.taskId,
      table.chunkSequence,
      table.sourceVersion
    ),
    projectSessionIdx: index('idx_workspace_resource_chunks_project_session').on(
      table.projectId,
      table.sessionId,
      table.startedAt
    ),
    projectWorkspaceIdx: index('idx_workspace_resource_chunks_project_workspace').on(
      table.projectId,
      table.workspaceId,
      table.startedAt
    ),
    expiresIdx: index('idx_workspace_resource_chunks_expires').on(table.expiresAt),
  })
);

export type WorkspaceResourceChunkRow = typeof workspaceResourceChunks.$inferSelect;

// =============================================================================
// Agent Sessions
// =============================================================================
export const agentSessions = sqliteTable(
  'agent_sessions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('running'),
    label: text('label'),
    agentType: text('agent_type'),
    agentProfileId: text('agent_profile_id').references(() => agentProfiles.id, {
      onDelete: 'set null',
    }),
    agentCredentialSource: text('agent_credential_source', {
      enum: ['user', 'project', 'platform'],
    }).default('user'),
    /** Resolution tier that chose the credential. Null on rows written before 0215. */
    agentCredentialScope: text('agent_credential_scope', {
      enum: ['run', 'profile', 'project', 'user', 'platform'],
    }),
    agentCredentialReference: text('agent_credential_reference'),
    agentCredentialProvider: text('agent_credential_provider'),
    agentProviderMode: text('agent_provider_mode'),
    agentCredentialGeneration: integer('agent_credential_generation').notNull().default(0),
    skillId: text('skill_id').references(() => skills.id, { onDelete: 'set null' }),
    runtimeContractJson: text('runtime_contract_json'),
    worktreePath: text('worktree_path'),
    stoppedAt: text('stopped_at'),
    suspendedAt: text('suspended_at'),
    errorMessage: text('error_message'),
    lastPrompt: text('last_prompt'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    workspaceIdIdx: index('idx_agent_sessions_workspace_id').on(table.workspaceId),
    userIdIdx: index('idx_agent_sessions_user_id').on(table.userId),
    agentProfileIdIdx: index('idx_agent_sessions_agent_profile_id').on(table.agentProfileId),
    credentialReferenceIdx: index('idx_agent_sessions_credential_reference')
      .on(table.agentCredentialReference)
      .where(sql`agent_credential_reference IS NOT NULL`),
    skillIdIdx: index('idx_agent_sessions_skill_id').on(table.skillId),
    // Compound index for filtered session queries (P2 fix).
    workspaceUserStatusIdx: index('idx_agent_sessions_ws_user_status').on(
      table.workspaceId,
      table.userId,
      table.status
    ),
  })
);

// =============================================================================
// Credential Limit Observation Windows
// =============================================================================
export const credentialLimitWindows = sqliteTable(
  'credential_limit_windows',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    credentialReference: text('credential_reference').notNull(),
    windowType: text('window_type').notNull(),
    credentialSource: text('credential_source', {
      enum: ['user', 'project', 'platform'],
    }).notNull(),
    provider: text('provider').notNull(),
    providerMode: text('provider_mode').notNull(),
    agentType: text('agent_type'),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'set null' }),
    agentSessionId: text('agent_session_id').references(() => agentSessions.id, {
      onDelete: 'set null',
    }),
    chatSessionId: text('chat_session_id'),
    source: text('source').notNull(),
    status: text('status', {
      enum: ['allowed', 'allowed_warning', 'rejected', 'unknown'],
    }).notNull(),
    lastEventLevel: text('last_event_level', {
      enum: ['ok', 'warning', 'critical', 'rejected'],
    })
      .notNull()
      .default('ok'),
    utilizationPercent: real('utilization_percent'),
    limitAmount: integer('limit_amount'),
    remainingAmount: integer('remaining_amount'),
    windowMinutes: integer('window_minutes'),
    resetsAt: integer('resets_at'),
    observedAt: integer('observed_at').notNull(),
    freshnessMs: integer('freshness_ms').notNull().default(0),
    lastEventDeliveryKey: text('last_event_delivery_key'),
    duplicateSampleCount: integer('duplicate_sample_count').notNull().default(0),
    staleSampleCount: integer('stale_sample_count').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.projectId, table.credentialReference, table.windowType] }),
    projectSessionIdx: index('idx_credential_limit_windows_project_session').on(
      table.projectId,
      table.workspaceId,
      table.agentSessionId
    ),
    observedAtIdx: index('idx_credential_limit_windows_observed_at').on(table.observedAt),
    credentialWindowObservedIdx: index(
      'idx_credential_limit_windows_credential_window_observed'
    ).on(table.credentialReference, table.windowType, sql`${table.observedAt} DESC`),
    rejectedResetIdx: index('idx_credential_limit_windows_rejected_reset').on(
      table.status,
      table.resetsAt,
      table.observedAt
    ),
    userSourceObservedIdx: index('idx_credential_limit_windows_user_source_observed').on(
      table.userId,
      table.credentialSource,
      table.observedAt
    ),
    projectUpdatedIdx: index('idx_credential_limit_windows_project_updated').on(
      table.projectId,
      table.updatedAt,
      table.credentialReference,
      table.windowType
    ),
    updatedGlobalIdx: index('idx_credential_limit_windows_updated_global').on(
      table.updatedAt,
      table.projectId,
      table.credentialReference,
      table.windowType
    ),
    projectDeliveryIdx: index('idx_credential_limit_windows_project_delivery')
      .on(table.projectId, table.lastEventDeliveryKey)
      .where(sql`last_event_delivery_key IS NOT NULL`),
  })
);

// =============================================================================
// Runtime-neutral Session Snapshots
// =============================================================================
export const sessionSnapshots = sqliteTable(
  'session_snapshots',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'set null' }),
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'set null' }),
    nodeId: text('node_id').references(() => nodes.id, { onDelete: 'set null' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    chatSessionId: text('chat_session_id').notNull(),
    agentSessionId: text('agent_session_id'),
    runtime: text('runtime').notNull(),
    status: text('status').notNull().default('pending'),
    degradation: text('degradation').notNull().default('none'),
    homeR2Key: text('home_r2_key'),
    wipR2Key: text('wip_r2_key'),
    manifestR2Key: text('manifest_r2_key').notNull(),
    baseCommit: text('base_commit'),
    expiresAt: text('expires_at').notNull(),
    runtimeContractJson: text('runtime_contract_json'),
    manifestJson: text('manifest_json'),
    restoreStatus: text('restore_status'),
    restoreMessage: text('restore_message'),
    restoredAt: text('restored_at'),
    sleepingAt: text('sleeping_at'),
    recoveryStatus: text('recovery_status'),
    recoveryTaskId: text('recovery_task_id'),
    recoveryAttemptId: text('recovery_attempt_id'),
    recoveryWorkspaceId: text('recovery_workspace_id').references(() => workspaces.id, {
      onDelete: 'set null',
    }),
    recoveryAttempts: integer('recovery_attempts').notNull().default(0),
    recoveryError: text('recovery_error'),
    recoveryClaimedAt: text('recovery_claimed_at'),
    evictionRecoveryWorkspaceId: text('eviction_recovery_workspace_id'),
    evictionRecoveryNodeId: text('eviction_recovery_node_id'),
    evictionRecoveryGeneration: text('eviction_recovery_generation'),
    /** Pre-eviction activity evidence; null retains legacy reconciliation behavior. */
    evictionRecoveryInterruptedWork: integer('eviction_recovery_interrupted_work', {
      mode: 'boolean',
    }),
    /**
     * When a wake attempt last reported failure, as a canonical
     * `toISOString()` value — the decay predicate compares it lexicographically
     * against another `toISOString()` cutoff, so a non-canonical string would
     * silently misbehave. Written by both writers of `recovery_status='failed'`
     * (`failSessionSnapshotRecovery` and `failAndRestoreSessionRecoveryHandoff`,
     * pinned by `session-snapshot-failed-writer-coverage.test.ts`), and cleared
     * by every path that resets `recoveryAttempts`. Drives the attempt-budget
     * decay in `session-snapshot-recovery-budget.ts`.
     */
    recoveryFailedAt: text('recovery_failed_at'),
    sleepStatus: text('sleep_status'),
    sleepAfter: text('sleep_after'),
    sleepAttempts: integer('sleep_attempts').notNull().default(0),
    sleepError: text('sleep_error'),
    sleepClaimId: text('sleep_claim_id'),
    sleepClaimedAt: text('sleep_claimed_at'),
    sleepStoppingSince: text('sleep_stopping_since'),
    /**
     * Bounded sleep-failure episode (`services/session-sleep-episode.ts`): when the
     * current sleep episode first claimed the session, and how many attempts in it
     * failed. Neither is reset by a capture generation; only a finished sleep, a wake,
     * or a human follow-up ends the episode (migration 0179).
     */
    sleepEpisodeStartedAt: text('sleep_episode_started_at'),
    sleepEpisodeFailures: integer('sleep_episode_failures').notNull().default(0),
    /**
     * The episode a person's Sleep made required: equal to `sleepEpisodeStartedAt` while that
     * episode lasts, stale once it ends (migration 0217, `isPersonRequiredSleepEpisode`).
     */
    sleepRequiredEpisodeStartedAt: text('sleep_required_episode_started_at'),
    /** The bounded-failure decision record (`SessionSleepFallbackRecord`), or NULL. */
    sleepFallbackJson: text('sleep_fallback_json'),
    /** What SAM last asked the agent before a sleep (`SleepQuestionRecord`), or NULL. */
    sleepQuestionJson: text('sleep_question_json'),
    /** Exact startup-failure runtime/agent scope retained across queued sleep retries. */
    startupFailureIntentJson: text('startup_failure_intent_json'),
    cleanupIdentityJson: text('cleanup_identity_json'),
    snapshotGeneration: text('snapshot_generation'),
    captureGeneration: text('capture_generation'),
    /**
     * The save size limit `prepare` gave the agent for `captureGeneration`, in bytes. The
     * capture's uploads and completion are checked against it. NULL: not recorded (a capture
     * prepared before migration 0286), so the limit as it is now applies.
     */
    captureBudgetBytes: integer('capture_budget_bytes'),
    captureError: text('capture_error'),
    authorizedHomeBytes: integer('authorized_home_bytes'),
    authorizedHomeSha256: text('authorized_home_sha256'),
    authorizedWipBytes: integer('authorized_wip_bytes'),
    authorizedWipSha256: text('authorized_wip_sha256'),
    homeSha256: text('home_sha256'),
    wipSha256: text('wip_sha256'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    deleteProjectIdIdx: index('idx_delete_session_snapshots_project_id').on(table.projectId),
    failedEvictionRetryIdx: index('idx_session_snapshots_failed_eviction_retry')
      .on(table.updatedAt)
      .where(sql`recovery_status = 'failed' AND eviction_recovery_workspace_id IS NOT NULL`),
    chatSessionIdUnique: uniqueIndex('idx_session_snapshots_chat_session_id').on(
      table.chatSessionId
    ),
    workspaceIdIdx: index('idx_session_snapshots_workspace_id').on(table.workspaceId),
    expiresAtIdx: index('idx_session_snapshots_expires_at').on(table.expiresAt),
    recoveryStatusIdx: index('idx_session_snapshots_recovery_status').on(
      table.recoveryStatus,
      table.expiresAt
    ),
    recoveryClaimIdx: index('idx_session_snapshots_recovery_claim').on(
      table.recoveryStatus,
      table.recoveryClaimedAt
    ),
    sleepDueIdx: index('idx_session_snapshots_sleep_due').on(table.sleepStatus, table.sleepAfter),
    sleepClaimIdx: index('idx_session_snapshots_sleep_claim').on(
      table.sleepStatus,
      table.sleepClaimedAt
    ),
    sleepStoppingSinceIdx: index('idx_session_snapshots_sleep_stopping_since').on(
      table.sleepStatus,
      table.sleepStoppingSince
    ),
    sleepExpiryIdx: index('idx_session_snapshots_sleep_expiry').on(
      table.sleepStatus,
      table.expiresAt
    ),
  })
);

/**
 * Saves kept after a wake could not restore their files (`apps/api/src/services/session-kept-saves.ts`,
 * migration 0281). Each row protects one replaced generation's R2 objects until `expiresAt`.
 */
export const sessionSnapshotKeptSaves = sqliteTable(
  'session_snapshot_kept_saves',
  {
    id: text('id').primaryKey(),
    chatSessionId: text('chat_session_id').notNull(),
    snapshotGeneration: text('snapshot_generation').notNull(),
    /** NULL once the project or user is deleted; the purge then deletes the objects. */
    projectId: text('project_id').references(() => projects.id, { onDelete: 'set null' }),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    homeR2Key: text('home_r2_key'),
    wipR2Key: text('wip_r2_key'),
    manifestR2Key: text('manifest_r2_key').notNull(),
    homeSha256: text('home_sha256'),
    wipSha256: text('wip_sha256'),
    totalBytes: integer('total_bytes'),
    baseCommit: text('base_commit'),
    gitBranch: text('git_branch'),
    /** What the failed wake reported as restored; NULL when the VM agent did not say. */
    homeRestored: integer('home_restored', { mode: 'boolean' }),
    repositoryRestored: integer('repository_restored', { mode: 'boolean' }),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at').notNull(),
  },
  (table) => ({
    generationUnique: uniqueIndex('idx_session_snapshot_kept_saves_generation').on(
      table.chatSessionId,
      table.snapshotGeneration
    ),
    expiresAtIdx: index('idx_session_snapshot_kept_saves_expires_at').on(table.expiresAt),
    projectIdIdx: index('idx_session_snapshot_kept_saves_project_id').on(table.projectId),
    userIdIdx: index('idx_session_snapshot_kept_saves_user_id').on(table.userId),
  })
);

// =============================================================================
// Agent Settings (per-user, per-agent configuration)
// =============================================================================
export const agentSettings = sqliteTable(
  'agent_settings',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    agentType: text('agent_type').notNull(),
    model: text('model'),
    permissionMode: text('permission_mode'),
    allowedTools: text('allowed_tools'),
    deniedTools: text('denied_tools'),
    additionalEnv: text('additional_env'),
    /** OpenCode inference provider: 'opencode-zen' | 'opencode-go' | 'custom'. null = use default (zen). */
    opencodeProvider: text('opencode_provider'),
    /** Base URL for the custom OpenCode provider. */
    opencodeBaseUrl: text('opencode_base_url'),
    /** Explicit provider mode for Claude Code / Codex: 'sam' | 'user-api-key' | 'oauth'. null = not set. */
    providerMode: text('provider_mode'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(cast(unixepoch() * 1000 as integer))`),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(cast(unixepoch() * 1000 as integer))`),
  },
  (table) => ({
    userIdIdx: index('idx_agent_settings_user_id').on(table.userId),
    userAgentTypeUnique: uniqueIndex('idx_agent_settings_user_agent_type').on(
      table.userId,
      table.agentType
    ),
  })
);

// =============================================================================
// Agent Profiles (per-project or global role definitions)
//
// Partial index note: The SQL migration (0028_agent_profiles.sql) defines two
// partial unique indexes that Drizzle ORM cannot express:
//   - idx_agent_profiles_project_name: UNIQUE(project_id, name) WHERE project_id IS NOT NULL
//   - idx_agent_profiles_global_name:  UNIQUE(user_id, name) WHERE project_id IS NULL
// The Drizzle-side index below only covers the project-scoped case. Global
// (per-user) profile name uniqueness is enforced by the raw SQL migration only.
// =============================================================================
export const agentProfiles = sqliteTable(
  'agent_profiles',
  {
    id: text('id').primaryKey(),
    /** Null for global (user-scoped) profiles; set for project-specific profiles. Cascade on project delete. */
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    agentType: text('agent_type').notNull().default('claude-code'),
    model: text('model'),
    effort: text('effort').notNull().default('auto'),
    permissionMode: text('permission_mode'),
    systemPromptAppend: text('system_prompt_append'),
    maxTurns: integer('max_turns'),
    timeoutMinutes: integer('timeout_minutes'),
    vmSizeOverride: text('vm_size_override'),
    resourceRequirementsJson: text('resource_requirements_json'),
    /** Retired 2026-11-14: the compute pool decides provider and location. Neither read nor written. */
    provider: text('provider'),
    /** Retired 2026-11-14 with `provider`. Neither read nor written. */
    vmLocation: text('vm_location'),
    workspaceProfile: text('workspace_profile'),
    /** Runtime preference: null = automatic, 'vm' = cloud VM, 'cf-container' = Cloudflare Container. */
    runtime: text('runtime'),
    /** Devcontainer config name override. null = inherit from project/platform defaults. */
    devcontainerConfigName: text('devcontainer_config_name'),
    taskMode: text('task_mode'),
    /** JSON GitHubCliPolicy. null = inherit full installation token behavior. */
    githubCliPolicy: text('github_cli_policy'),
    /** JSON array of callable model ids for run_ai_model. null = inherit the project. */
    agentModelsJson: text('agent_models_json'),
    isBuiltin: integer('is_builtin').notNull().default(0),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    // Note: The SQL migration (0028_agent_profiles.sql) defines two partial unique indexes:
    //   idx_agent_profiles_project_name WHERE project_id IS NOT NULL
    //   idx_agent_profiles_global_name  WHERE project_id IS NULL (per-user)
    // Drizzle ORM does not support partial/conditional indexes, so only the
    // project-scoped index is represented here. Global-profile uniqueness is
    // enforced by the raw SQL migration only.
    projectNameUnique: uniqueIndex('idx_agent_profiles_project_name').on(
      table.projectId,
      table.name
    ),
    projectIdIdx: index('idx_agent_profiles_project_id').on(table.projectId),
    userIdIdx: index('idx_agent_profiles_user_id').on(table.userId),
  })
);

export type AgentProfileRow = typeof agentProfiles.$inferSelect;
export type NewAgentProfileRow = typeof agentProfiles.$inferInsert;

/** Per-person "hide from new chat" picker choices (migration 0201). A row exists only while hidden. */
export const agentProfilePickerHidden = sqliteTable(
  'agent_profile_picker_hidden',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    profileId: text('profile_id')
      .notNull()
      .references(() => agentProfiles.id, { onDelete: 'cascade' }),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    deleteProjectIdIdx: index('idx_delete_agent_profile_picker_hidden_project_id').on(
      table.projectId
    ),
    pk: primaryKey({ columns: [table.userId, table.projectId, table.profileId] }),
    profileIdx: index('idx_agent_profile_picker_hidden_profile').on(table.profileId),
  })
);

// =============================================================================
// Skills (per-project repeatable-work definitions)
// =============================================================================
export const skills = sqliteTable(
  'skills',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    /** null = use the agent of the profile chosen for the run (migration 0200). */
    agentType: text('agent_type'),
    model: text('model'),
    effort: text('effort'),
    permissionMode: text('permission_mode'),
    systemPromptAppend: text('system_prompt_append'),
    maxTurns: integer('max_turns'),
    timeoutMinutes: integer('timeout_minutes'),
    vmSizeOverride: text('vm_size_override'),
    /** Retired 2026-11-14: the compute pool decides provider and location. Neither read nor written. */
    provider: text('provider'),
    /** Retired 2026-11-14 with `provider`. Neither read nor written. */
    vmLocation: text('vm_location'),
    workspaceProfile: text('workspace_profile'),
    runtime: text('runtime'),
    devcontainerConfigName: text('devcontainer_config_name'),
    taskMode: text('task_mode').default('task'),
    resourceRequirementsJson: text('resource_requirements_json'),
    defaultProfileId: text('default_profile_id').references(() => agentProfiles.id, {
      onDelete: 'set null',
    }),
    /** JSON array of callable model ids for run_ai_model. null = inherit the profile/project. */
    agentModelsJson: text('agent_models_json'),
    isBuiltin: integer('is_builtin').notNull().default(0),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    projectNameUnique: uniqueIndex('idx_skills_project_name').on(table.projectId, table.name),
    projectIdIdx: index('idx_skills_project_id').on(table.projectId),
    userIdIdx: index('idx_skills_user_id').on(table.userId),
    defaultProfileIdx: index('idx_skills_default_profile_id').on(table.defaultProfileId),
  })
);

export type SkillRow = typeof skills.$inferSelect;
export type NewSkillRow = typeof skills.$inferInsert;

// =============================================================================
// Agent model call usage (per project, per UTC month; amounts in micro-USD)
// =============================================================================

export const agentModelMonthlyUsage = sqliteTable(
  'agent_model_monthly_usage',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** UTC month, YYYY-MM. */
    month: text('month').notNull(),
    /** Estimates held by calls still running. */
    reservedMicroUsd: integer('reserved_micro_usd').notNull().default(0),
    spentMicroUsd: integer('spent_micro_usd').notNull().default(0),
    callCount: integer('call_count').notNull().default(0),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.projectId, table.month] }),
  })
);

export const agentModelUsageByModel = sqliteTable(
  'agent_model_usage_by_model',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    month: text('month').notNull(),
    modelId: text('model_id').notNull(),
    callCount: integer('call_count').notNull().default(0),
    errorCount: integer('error_count').notNull().default(0),
    spentMicroUsd: integer('spent_micro_usd').notNull().default(0),
    lastCalledAt: integer('last_called_at'),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.projectId, table.month, table.modelId] }),
  })
);

/**
 * Bring-your-own MCP servers injected into agent sessions alongside SAM's own `sam-mcp`.
 *
 * The URL, the token and the custom headers are AES-256-GCM encrypted
 * (`services/encryption.ts`). The URL is a secret because providers issue pre-signed MCP URLs
 * with the credential embedded in the path/query; `urlHost` is the display-only
 * `scheme://host` the API returns instead, as `headerNames` is for the headers. `projectId`
 * NULL means personal scope; a project row overrides a personal row with the same name.
 */
export const mcpConnections = sqliteTable(
  'mcp_connections',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** AES-256-GCM ciphertext (base64) of the full MCP endpoint URL. */
    encryptedUrl: text('encrypted_url').notNull(),
    /** AES-256-GCM IV (base64) for `encryptedUrl`. */
    urlIv: text('url_iv').notNull(),
    /** Display-only `scheme://host`. Never the path or query. */
    urlHost: text('url_host').notNull(),
    authType: text('auth_type').notNull().default('bearer'),
    /** AES-256-GCM ciphertext (base64). Null when authType is 'none'. */
    encryptedToken: text('encrypted_token'),
    /** AES-256-GCM IV (base64). Null when authType is 'none'. */
    tokenIv: text('token_iv'),
    /** Display-only JSON array of custom header names. Never the values. */
    headerNames: text('header_names').notNull().default('[]'),
    /** AES-256-GCM ciphertext (base64) of the JSON `[{name, value}]` list. Null when none. */
    encryptedHeaders: text('encrypted_headers'),
    /** AES-256-GCM IV (base64) for `encryptedHeaders`. Null when none. */
    headersIv: text('headers_iv'),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    // Partial, mirroring 0120_mcp_connections.sql. Without the WHERE clauses these would be
    // FULL unique indexes, which is different semantics: a non-partial UNIQUE(user_id, name)
    // also covers project rows (every row has a non-null user_id) and would wrongly stop a
    // user from having a personal and a project connection with the same name.
    projectNameUnique: uniqueIndex('idx_mcp_connections_project_name')
      .on(table.projectId, table.name)
      .where(sql`project_id IS NOT NULL`),
    userNameUnique: uniqueIndex('idx_mcp_connections_user_name')
      .on(table.userId, table.name)
      .where(sql`project_id IS NULL`),
    userIdIdx: index('idx_mcp_connections_user_id').on(table.userId),
    projectIdIdx: index('idx_mcp_connections_project_id').on(table.projectId),
  })
);

export type McpConnectionRow = typeof mcpConnections.$inferSelect;
export type NewMcpConnectionRow = typeof mcpConnections.$inferInsert;

const profileRuntimeBaseColumns = () => ({
  id: text('id').primaryKey(),
  profileId: text('profile_id')
    .notNull()
    .references(() => agentProfiles.id, { onDelete: 'cascade' }),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  isSecret: integer('is_secret', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at')
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text('updated_at')
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

/** Per-profile runtime environment variables injected into task workspaces.
 *  Secret values are AES-256-GCM encrypted; non-secret values are stored in plaintext. */
export const profileRuntimeEnvVars = sqliteTable(
  'profile_runtime_env_vars',
  {
    ...profileRuntimeBaseColumns(),
    envKey: text('env_key').notNull(),
    /** When isSecret=true: AES-256-GCM ciphertext (base64). When isSecret=false: plaintext value. */
    storedValue: text('stored_value').notNull(),
    /** AES-256-GCM IV (base64). Null when isSecret=false (value stored in plaintext). */
    valueIv: text('value_iv'),
  },
  (table) => ({
    profileKeyUnique: uniqueIndex('idx_profile_runtime_env_profile_key').on(
      table.profileId,
      table.envKey
    ),
    userProfileIdx: index('idx_profile_runtime_env_user_profile').on(table.userId, table.profileId),
  })
);

/** Per-profile runtime files injected into task workspaces.
 *  Secret files are AES-256-GCM encrypted; non-secret files are stored in plaintext. */
export const profileRuntimeFiles = sqliteTable(
  'profile_runtime_files',
  {
    ...profileRuntimeBaseColumns(),
    filePath: text('file_path').notNull(),
    /** When isSecret=true: AES-256-GCM ciphertext (base64). When isSecret=false: plaintext content. */
    storedContent: text('stored_content').notNull(),
    /** AES-256-GCM IV (base64). Null when isSecret=false (content stored in plaintext). */
    contentIv: text('content_iv'),
  },
  (table) => ({
    profilePathUnique: uniqueIndex('idx_profile_runtime_files_profile_path').on(
      table.profileId,
      table.filePath
    ),
    userProfileIdx: index('idx_profile_runtime_files_user_profile').on(
      table.userId,
      table.profileId
    ),
  })
);

const skillRuntimeBaseColumns = () => ({
  id: text('id').primaryKey(),
  skillId: text('skill_id')
    .notNull()
    .references(() => skills.id, { onDelete: 'cascade' }),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  isSecret: integer('is_secret', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at')
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text('updated_at')
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export const skillRuntimeEnvVars = sqliteTable(
  'skill_runtime_env_vars',
  {
    ...skillRuntimeBaseColumns(),
    envKey: text('env_key').notNull(),
    storedValue: text('stored_value').notNull(),
    valueIv: text('value_iv'),
  },
  (table) => ({
    skillKeyUnique: uniqueIndex('idx_skill_runtime_env_skill_key').on(table.skillId, table.envKey),
    userSkillIdx: index('idx_skill_runtime_env_user_skill').on(table.userId, table.skillId),
  })
);

export const skillRuntimeFiles = sqliteTable(
  'skill_runtime_files',
  {
    ...skillRuntimeBaseColumns(),
    filePath: text('file_path').notNull(),
    storedContent: text('stored_content').notNull(),
    contentIv: text('content_iv'),
  },
  (table) => ({
    skillPathUnique: uniqueIndex('idx_skill_runtime_files_skill_path').on(
      table.skillId,
      table.filePath
    ),
    userSkillIdx: index('idx_skill_runtime_files_user_skill').on(table.userId, table.skillId),
  })
);

// =============================================================================
// UI Governance
// =============================================================================
export const uiStandards = sqliteTable(
  'ui_standards',
  {
    id: text('id').primaryKey(),
    version: text('version').notNull().unique(),
    status: text('status').notNull(),
    name: text('name').notNull(),
    visualDirection: text('visual_direction').notNull(),
    mobileFirstRulesRef: text('mobile_first_rules_ref').notNull(),
    accessibilityRulesRef: text('accessibility_rules_ref').notNull(),
    ownerRole: text('owner_role').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    statusIdx: index('idx_ui_standards_status').on(table.status),
  })
);

export const themeTokens = sqliteTable(
  'theme_tokens',
  {
    id: text('id').primaryKey(),
    standardId: text('standard_id')
      .notNull()
      .references(() => uiStandards.id, { onDelete: 'cascade' }),
    tokenNamespace: text('token_namespace').notNull(),
    tokenName: text('token_name').notNull(),
    tokenValue: text('token_value').notNull(),
    mode: text('mode').notNull().default('default'),
    isDeprecated: integer('is_deprecated', { mode: 'boolean' }).notNull().default(false),
    replacementToken: text('replacement_token'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    standardIdIdx: index('idx_theme_tokens_standard_id').on(table.standardId),
  })
);

export const componentDefinitions = sqliteTable(
  'component_definitions',
  {
    id: text('id').primaryKey(),
    standardId: text('standard_id')
      .notNull()
      .references(() => uiStandards.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    category: text('category').notNull(),
    supportedSurfacesJson: text('supported_surfaces_json').notNull(),
    requiredStatesJson: text('required_states_json').notNull(),
    usageGuidance: text('usage_guidance').notNull(),
    accessibilityNotes: text('accessibility_notes').notNull(),
    mobileBehavior: text('mobile_behavior').notNull(),
    desktopBehavior: text('desktop_behavior').notNull(),
    status: text('status').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    standardIdIdx: index('idx_component_defs_standard_id').on(table.standardId),
  })
);

export const complianceChecklists = sqliteTable(
  'compliance_checklists',
  {
    id: text('id').primaryKey(),
    standardId: text('standard_id')
      .notNull()
      .references(() => uiStandards.id, { onDelete: 'cascade' }),
    version: text('version').notNull(),
    itemsJson: text('items_json').notNull(),
    appliesToJson: text('applies_to_json').notNull(),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(false),
    publishedAt: text('published_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    standardIdIdx: index('idx_checklists_standard_id').on(table.standardId),
  })
);

export const agentInstructionSets = sqliteTable(
  'agent_instruction_sets',
  {
    id: text('id').primaryKey(),
    standardId: text('standard_id')
      .notNull()
      .references(() => uiStandards.id, { onDelete: 'cascade' }),
    version: text('version').notNull(),
    instructionBlocksJson: text('instruction_blocks_json').notNull(),
    examplesRef: text('examples_ref'),
    requiredChecklistVersion: text('required_checklist_version').notNull(),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    standardIdIdx: index('idx_instruction_sets_standard_id').on(table.standardId),
  })
);

export const exceptionRequests = sqliteTable(
  'exception_requests',
  {
    id: text('id').primaryKey(),
    standardId: text('standard_id')
      .notNull()
      .references(() => uiStandards.id, { onDelete: 'cascade' }),
    requestedBy: text('requested_by').notNull(),
    rationale: text('rationale').notNull(),
    scope: text('scope').notNull(),
    expirationDate: text('expiration_date').notNull(),
    approver: text('approver'),
    status: text('status').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    standardIdIdx: index('idx_exception_requests_standard_id').on(table.standardId),
  })
);

export const complianceRuns = sqliteTable(
  'compliance_runs',
  {
    id: text('id').primaryKey(),
    standardId: text('standard_id')
      .notNull()
      .references(() => uiStandards.id, { onDelete: 'cascade' }),
    checklistVersion: text('checklist_version').notNull(),
    authorType: text('author_type').notNull(),
    changeRef: text('change_ref').notNull(),
    status: text('status').notNull(),
    findingsJson: text('findings_json'),
    reviewedBy: text('reviewed_by'),
    /** Null when no exception was granted. set null on exception delete — run record preserved for audit. */
    exceptionRequestId: text('exception_request_id').references(() => exceptionRequests.id, {
      onDelete: 'set null',
    }),
    completedAt: text('completed_at'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    standardIdIdx: index('idx_compliance_runs_standard_id').on(table.standardId),
  })
);

export const migrationWorkItems = sqliteTable(
  'migration_work_items',
  {
    id: text('id').primaryKey(),
    standardId: text('standard_id')
      .notNull()
      .references(() => uiStandards.id, { onDelete: 'cascade' }),
    surface: text('surface').notNull(),
    targetRef: text('target_ref').notNull(),
    priority: text('priority').notNull(),
    status: text('status').notNull(),
    owner: text('owner').notNull(),
    dueMilestone: text('due_milestone'),
    notes: text('notes'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    standardIdIdx: index('idx_migration_items_standard_id').on(table.standardId),
  })
);

// Type exports for inference
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Credential = typeof credentials.$inferSelect;
export type NewCredential = typeof credentials.$inferInsert;
export type GitHubInstallation = typeof githubInstallations.$inferSelect;
export type NewGitHubInstallation = typeof githubInstallations.$inferInsert;
export type Project = typeof projects.$inferSelect;
export type NewProject = typeof projects.$inferInsert;
export type ProjectMember = typeof projectMembers.$inferSelect;
export type NewProjectMember = typeof projectMembers.$inferInsert;
export type ProjectInviteLink = typeof projectInviteLinks.$inferSelect;
export type NewProjectInviteLink = typeof projectInviteLinks.$inferInsert;
export type ProjectAccessRequest = typeof projectAccessRequests.$inferSelect;
export type NewProjectAccessRequest = typeof projectAccessRequests.$inferInsert;
export type ProjectRuntimeEnvVar = typeof projectRuntimeEnvVars.$inferSelect;
export type NewProjectRuntimeEnvVar = typeof projectRuntimeEnvVars.$inferInsert;
export type ProjectRuntimeFile = typeof projectRuntimeFiles.$inferSelect;
export type NewProjectRuntimeFile = typeof projectRuntimeFiles.$inferInsert;
export type ProjectGithubRepository = typeof projectGithubRepositories.$inferSelect;
export type NewProjectGithubRepository = typeof projectGithubRepositories.$inferInsert;
export type ProfileRuntimeEnvVar = typeof profileRuntimeEnvVars.$inferSelect;
export type NewProfileRuntimeEnvVar = typeof profileRuntimeEnvVars.$inferInsert;
export type ProfileRuntimeFile = typeof profileRuntimeFiles.$inferSelect;
export type NewProfileRuntimeFile = typeof profileRuntimeFiles.$inferInsert;
export type Mission = typeof missions.$inferSelect;
export type NewMission = typeof missions.$inferInsert;
export type Task = typeof tasks.$inferSelect;
export type NewTask = typeof tasks.$inferInsert;
export type TaskDependency = typeof taskDependencies.$inferSelect;
export type NewTaskDependency = typeof taskDependencies.$inferInsert;
export type TaskStatusEvent = typeof taskStatusEvents.$inferSelect;
export type NewTaskStatusEvent = typeof taskStatusEvents.$inferInsert;
export type Node = typeof nodes.$inferSelect;
export type NewNode = typeof nodes.$inferInsert;
export type Workspace = typeof workspaces.$inferSelect;
export type NewWorkspace = typeof workspaces.$inferInsert;
export type AgentSession = typeof agentSessions.$inferSelect;
export type NewAgentSession = typeof agentSessions.$inferInsert;
export type CredentialLimitWindow = typeof credentialLimitWindows.$inferSelect;
export type NewCredentialLimitWindow = typeof credentialLimitWindows.$inferInsert;
export type SessionSnapshotKeptSave = typeof sessionSnapshotKeptSaves.$inferSelect;
export type SessionSnapshot = typeof sessionSnapshots.$inferSelect;
export type NewSessionSnapshot = typeof sessionSnapshots.$inferInsert;
export type UIStandard = typeof uiStandards.$inferSelect;
export type NewUIStandard = typeof uiStandards.$inferInsert;
export type ThemeToken = typeof themeTokens.$inferSelect;
export type NewThemeToken = typeof themeTokens.$inferInsert;
export type ComponentDefinition = typeof componentDefinitions.$inferSelect;
export type NewComponentDefinition = typeof componentDefinitions.$inferInsert;
export type ComplianceChecklist = typeof complianceChecklists.$inferSelect;
export type NewComplianceChecklist = typeof complianceChecklists.$inferInsert;
export type AgentInstructionSet = typeof agentInstructionSets.$inferSelect;
export type NewAgentInstructionSet = typeof agentInstructionSets.$inferInsert;
export type ExceptionRequest = typeof exceptionRequests.$inferSelect;
export type NewExceptionRequest = typeof exceptionRequests.$inferInsert;
export type ComplianceRun = typeof complianceRuns.$inferSelect;
export type NewComplianceRun = typeof complianceRuns.$inferInsert;
export type MigrationWorkItem = typeof migrationWorkItems.$inferSelect;
export type NewMigrationWorkItem = typeof migrationWorkItems.$inferInsert;
export type AgentSettingsRow = typeof agentSettings.$inferSelect;
export type NewAgentSettingsRow = typeof agentSettings.$inferInsert;

// =============================================================================
// API Tokens (stored in legacy smoke_test_tokens table)
// =============================================================================
export const apiTokens = sqliteTable(
  'smoke_test_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    name: text('name').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(sql`(cast(unixepoch() * 1000 as integer))`),
    lastUsedAt: integer('last_used_at', { mode: 'timestamp_ms' }),
    revokedAt: integer('revoked_at', { mode: 'timestamp_ms' }),
  },
  (table) => ({
    tokenHashIdx: uniqueIndex('idx_smoke_test_tokens_hash').on(table.tokenHash),
    userIdIdx: index('idx_smoke_test_tokens_user').on(table.userId),
  })
);

export type ApiToken = typeof apiTokens.$inferSelect;
export type NewApiToken = typeof apiTokens.$inferInsert;

// =============================================================================
// Project File Library (per-project encrypted file storage in R2)
//
// File content is AES-256-GCM encrypted and stored in R2 (not in D1). This
// table holds metadata only. The `r2Key` field points to the encrypted blob.
// Encrypt/decrypt logic: `services/file-encryption.ts`.
// projectId is NOT a FK — the project_files table was designed for soft
// references to avoid cascade complications with R2 cleanup.
// =============================================================================
export const projectFiles = sqliteTable(
  'project_files',
  {
    id: text('id').primaryKey(),
    /** Soft reference to projects table. No FK constraint — R2 cleanup handled separately. */
    projectId: text('project_id').notNull(),
    filename: text('filename').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    description: text('description'),
    uploadedBy: text('uploaded_by').notNull(),
    uploadSource: text('upload_source').notNull().default('user'),
    uploadSessionId: text('upload_session_id'),
    uploadTaskId: text('upload_task_id'),
    replacedAt: text('replaced_at'),
    replacedBy: text('replaced_by'),
    status: text('status').notNull().default('ready'),
    r2Key: text('r2_key').notNull(),
    extractedTextPreview: text('extracted_text_preview'),
    directory: text('directory').notNull().default('/'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    projectIdx: index('idx_project_files_project_id').on(table.projectId),
    projectStatusIdx: index('idx_project_files_project_status').on(table.projectId, table.status),
    projectSourceIdx: index('idx_project_files_project_source').on(
      table.projectId,
      table.uploadSource
    ),
    projectMimeIdx: index('idx_project_files_project_mime').on(table.projectId, table.mimeType),
    projectDirFilenameUniq: uniqueIndex('idx_project_files_project_dir_filename').on(
      table.projectId,
      table.directory,
      table.filename
    ),
    projectDirIdx: index('idx_project_files_project_dir').on(table.projectId, table.directory),
  })
);

export type ProjectFileRow = typeof projectFiles.$inferSelect;
export type NewProjectFile = typeof projectFiles.$inferInsert;

export const projectFileTags = sqliteTable(
  'project_file_tags',
  {
    fileId: text('file_id')
      .notNull()
      .references(() => projectFiles.id, { onDelete: 'cascade' }),
    tag: text('tag').notNull(),
    tagSource: text('tag_source').notNull().default('user'),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.fileId, table.tag] }),
    tagIdx: index('idx_project_file_tags_tag').on(table.tag),
  })
);

export type ProjectFileTagRow = typeof projectFileTags.$inferSelect;
export type NewProjectFileTag = typeof projectFileTags.$inferInsert;

// =============================================================================
// Triggers (Event-Driven Agent Triggers — Phase 0: Cron)
// =============================================================================
export const triggers = sqliteTable(
  'triggers',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    status: text('status').notNull().default('active'),
    sourceType: text('source_type').notNull(),
    cronExpression: text('cron_expression'),
    cronTimezone: text('cron_timezone').default('UTC'),
    skipIfRunning: integer('skip_if_running', { mode: 'boolean' }).notNull().default(true),
    promptTemplate: text('prompt_template').notNull(),
    /** Current authorized execution principal. Null means legacy owner-based execution. */
    executionUserId: text('execution_user_id').references(() => users.id, { onDelete: 'set null' }),
    /** Audit timestamp for execution principal assignment/transfer. */
    executionUserAuthorizedAt: text('execution_user_authorized_at'),
    /** Actor who authorized execution principal assignment/transfer. */
    executionUserAuthorizedBy: text('execution_user_authorized_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    /** Optional agent profile for triggered tasks. set null on profile delete — trigger continues with defaults. */
    agentProfileId: text('agent_profile_id').references(() => agentProfiles.id, {
      onDelete: 'set null',
    }),
    /** Optional skill for triggered tasks. set null on skill delete — trigger continues with profile/defaults. */
    skillId: text('skill_id').references(() => skills.id, { onDelete: 'set null' }),
    taskMode: text('task_mode').default('task'),
    vmSizeOverride: text('vm_size_override'),
    resourceRequirementsJson: text('resource_requirements_json'),
    maxConcurrent: integer('max_concurrent').notNull().default(1),
    lastTriggeredAt: text('last_triggered_at'),
    triggerCount: integer('trigger_count').notNull().default(0),
    /** Monotonic sequence for every execution attempt, including skipped attempts. */
    nextExecutionSequence: integer('next_execution_sequence').notNull().default(1),
    /** First execution sequence eligible for auto-pause after an explicit resume. */
    autoPauseResetSequence: integer('auto_pause_reset_sequence'),
    nextFireAt: text('next_fire_at'),
    credentialBlockedReason: text('credential_blocked_reason'),
    credentialBlockedAt: text('credential_blocked_at'),
    credentialBlockedBy: text('credential_blocked_by'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    deleteSkillIdIdx: index('idx_delete_triggers_skill_id').on(table.skillId),
    deleteAgentProfileIdIdx: index('idx_delete_triggers_agent_profile_id').on(table.agentProfileId),
    projectNameUnique: uniqueIndex('idx_triggers_project_name').on(table.projectId, table.name),
    cronSweepIdx: index('idx_triggers_cron_sweep')
      .on(table.sourceType, table.status, table.nextFireAt)
      .where(sql`source_type = 'cron' AND status = 'active'`),
    userIdIdx: index('idx_triggers_user_id').on(table.userId),
    projectIdIdx: index('idx_triggers_project_id').on(table.projectId),
  })
);

export type TriggerRow = typeof triggers.$inferSelect;
export type NewTriggerRow = typeof triggers.$inferInsert;

// =============================================================================
// Trigger Executions (audit log of every trigger firing attempt)
// =============================================================================
export const triggerExecutions = sqliteTable(
  'trigger_executions',
  {
    id: text('id').primaryKey(),
    triggerId: text('trigger_id')
      .notNull()
      .references(() => triggers.id, { onDelete: 'cascade' }),
    projectId: text('project_id').notNull(),
    status: text('status').notNull(),
    skipReason: text('skip_reason'),
    /** Soft FK to tasks table. Null when execution was skipped or failed before task creation. */
    taskId: text('task_id'),
    eventType: text('event_type'),
    renderedPrompt: text('rendered_prompt'),
    githubDeliveryId: text('github_delivery_id'),
    submissionRecordedAt: text('submission_recorded_at'),
    admissionSnapshotJson: text('admission_snapshot_json'),
    subjectKey: text('subject_key'),
    queueExpiresAt: text('queue_expires_at'),
    queueAttemptedAt: text('queue_attempted_at'),
    routedExecutionId: text('routed_execution_id'),
    routedTaskId: text('routed_task_id'),
    routedSessionId: text('routed_session_id'),
    errorMessage: text('error_message'),
    scheduledAt: text('scheduled_at'),
    startedAt: text('started_at'),
    completedAt: text('completed_at'),
    sequenceNumber: integer('sequence_number'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    activeIdx: index('idx_trigger_executions_active')
      .on(table.triggerId, table.status)
      .where(sql`status IN ('queued', 'running')`),
    triggerIdIdx: index('idx_trigger_executions_trigger_id').on(table.triggerId),
    // Inbox system error sweep (migration 0248): recently failed runs.
    failedCompletedIdx: index('idx_trigger_executions_failed_completed')
      .on(table.completedAt)
      .where(sql`status = 'failed'`),
    // Inbox automation sweep (migration 0248): an automation's newest finished run.
    finishedSequenceIdx: index('idx_trigger_executions_trigger_finished')
      .on(table.triggerId, table.sequenceNumber)
      .where(sql`status IN ('completed', 'failed')`),
    /** Newest runs of one trigger without a sort (migration 0255; the Overview brief's facts). */
    triggerSequenceIdx: index('idx_trigger_executions_trigger_sequence').on(
      table.triggerId,
      table.sequenceNumber,
      table.createdAt
    ),
    queueExpiryIdx: index('idx_trigger_queue_expiry')
      .on(table.queueExpiresAt)
      .where(sql`status IN ('waiting','queued')`),
    queueWaitingIdx: index('idx_trigger_queue_waiting')
      .on(table.triggerId, table.sequenceNumber)
      .where(sql`status = 'waiting'`),
    queueWebhookPromptsIdx: index('idx_trigger_queue_webhook_prompts')
      .on(table.status)
      .where(
        sql`event_type = 'webhook' AND queue_expires_at IS NOT NULL AND rendered_prompt IS NOT NULL`
      ),
    githubDeliveryUnique: uniqueIndex('idx_trigger_execution_github_delivery')
      .on(table.githubDeliveryId, table.triggerId)
      .where(sql`github_delivery_id IS NOT NULL`),
  })
);

export type TriggerExecutionRow = typeof triggerExecutions.$inferSelect;
export type NewTriggerExecutionRow = typeof triggerExecutions.$inferInsert;

// =============================================================================
// GitHub Trigger Configs (source-specific config for GitHub event triggers)
// =============================================================================
export const githubTriggerConfigs = sqliteTable(
  'github_trigger_configs',
  {
    id: text('id').primaryKey(),
    triggerId: text('trigger_id')
      .notNull()
      .references(() => triggers.id, { onDelete: 'cascade' }),
    eventType: text('event_type').notNull(),
    filtersJson: text('filters_json').notNull().default('{}'),
    subjectAffinity: integer('subject_affinity', { mode: 'boolean' }).notNull().default(false),
    queueMaxPending: integer('queue_max_pending').notNull().default(50),
    queueTtlSeconds: integer('queue_ttl_seconds').notNull().default(86400),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    triggerIdUnique: uniqueIndex('idx_github_trigger_configs_trigger_id').on(table.triggerId),
    eventTypeIdx: index('idx_github_trigger_configs_event_type').on(table.eventType),
  })
);

export type GitHubTriggerConfigRow = typeof githubTriggerConfigs.$inferSelect;
export type NewGitHubTriggerConfigRow = typeof githubTriggerConfigs.$inferInsert;

// =============================================================================
// GitHub Webhook Deliveries (dedup and audit trail)
// =============================================================================
export const githubWebhookDeliveries = sqliteTable(
  'github_webhook_deliveries',
  {
    id: text('id').primaryKey(),
    eventType: text('event_type').notNull(),
    action: text('action'),
    installationId: text('installation_id'),
    repositoryFullName: text('repository_full_name'),
    senderLogin: text('sender_login'),
    matchedTriggerId: text('matched_trigger_id'),
    decision: text('decision').notNull(),
    decisionReason: text('decision_reason'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    createdIdx: index('idx_github_webhook_deliveries_created').on(table.createdAt),
    installationIdx: index('idx_github_webhook_deliveries_installation').on(table.installationId),
  })
);

export type GitHubWebhookDeliveryRow = typeof githubWebhookDeliveries.$inferSelect;
export type NewGitHubWebhookDeliveryRow = typeof githubWebhookDeliveries.$inferInsert;

export const githubTriggerInbox = sqliteTable(
  'github_trigger_inbox',
  {
    id: text('id').primaryKey(),
    eventType: text('event_type').notNull(),
    payloadJson: text('payload_json'),
    state: text('state').notNull(),
    attempts: integer('attempts').notNull().default(0),
    availableAt: text('available_at').notNull(),
    leaseToken: text('lease_token'),
    leaseUntil: text('lease_until'),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at').notNull(),
  },
  (table) => ({
    dueIdx: index('idx_github_trigger_inbox_due').on(table.state, table.availableAt),
    expiryIdx: index('idx_github_trigger_inbox_expiry').on(table.expiresAt),
  })
);

// =============================================================================
// Generic Webhook Trigger Configs
// =============================================================================
export const webhookTriggerConfigs = sqliteTable(
  'webhook_trigger_configs',
  {
    triggerId: text('trigger_id')
      .primaryKey()
      .references(() => triggers.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    tokenLastFour: text('token_last_four').notNull(),
    tokenCreatedAt: text('token_created_at').notNull(),
    tokenRotatedAt: text('token_rotated_at'),
    claimId: text('claim_id'),
    claimExpiresAt: integer('claim_expires_at'),
    claimUserId: text('claim_user_id'),
    claimWorkspaceId: text('claim_workspace_id'),
    claimSessionId: text('claim_session_id'),
    sourceLabel: text('source_label'),
    filterMode: text('filter_mode').notNull().default('all'),
    filtersJson: text('filters_json').notNull().default('[]'),
    includedHeadersJson: text('included_headers_json').notNull().default('[]'),
    /** 'sam_bearer' (SAM token on /ingest) or a signed scheme with its own address. Fixed at creation. */
    verificationScheme: text('verification_scheme').notNull().default('sam_bearer'),
    /** Lowercase header carrying the HMAC for `hmac_sha256_body`. */
    signatureHeader: text('signature_header'),
    /** 'path' or 'header': where the sender's event ID is. Required for signed schemes. */
    eventIdSource: text('event_id_source'),
    eventIdKey: text('event_id_key'),
    /** AES-GCM ciphertext and nonce of the provider signing secret. Never returned by any API. */
    signingSecretEncrypted: text('signing_secret_encrypted'),
    signingSecretIv: text('signing_secret_iv'),
    signingSecretSetAt: text('signing_secret_set_at'),
    signingSecretSetBy: text('signing_secret_set_by'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    tokenHashUnique: uniqueIndex('idx_webhook_trigger_configs_token_hash').on(table.tokenHash),
    claimIdUnique: uniqueIndex('idx_webhook_trigger_configs_claim_id').on(table.claimId),
  })
);

export type WebhookTriggerConfigRow = typeof webhookTriggerConfigs.$inferSelect;
export type NewWebhookTriggerConfigRow = typeof webhookTriggerConfigs.$inferInsert;

// =============================================================================
// Generic Webhook Deliveries (bounded audit metadata; never stores raw payload)
// =============================================================================
export const webhookDeliveries = sqliteTable(
  'webhook_deliveries',
  {
    id: text('id').primaryKey(),
    triggerId: text('trigger_id')
      .notNull()
      .references(() => triggers.id, { onDelete: 'cascade' }),
    idempotencyKeyHash: text('idempotency_key_hash'),
    requestFingerprint: text('request_fingerprint').notNull(),
    outcome: text('outcome').notNull(),
    httpStatus: integer('http_status').notNull(),
    bodyBytes: integer('body_bytes').notNull(),
    processingToken: text('processing_token'),
    processingHeartbeatAt: text('processing_heartbeat_at'),
    executionId: text('execution_id').references(() => triggerExecutions.id, {
      onDelete: 'set null',
    }),
    errorCode: text('error_code'),
    receivedAt: text('received_at').notNull(),
    processedAt: text('processed_at'),
    expiresAt: text('expires_at').notNull(),
  },
  (table) => ({
    triggerReceivedIdx: index('idx_webhook_deliveries_trigger_received').on(
      table.triggerId,
      table.receivedAt,
      table.id
    ),
    idempotencyUnique: uniqueIndex('idx_webhook_deliveries_trigger_idempotency')
      .on(table.triggerId, table.idempotencyKeyHash)
      .where(sql`idempotency_key_hash IS NOT NULL`),
    expiresIdx: index('idx_webhook_deliveries_expires').on(table.expiresAt),
    executionIdx: index('idx_webhook_deliveries_execution').on(table.executionId),
    triggerFingerprintIdx: index('idx_webhook_deliveries_trigger_fingerprint').on(
      table.triggerId,
      table.requestFingerprint
    ),
    processingHeartbeatIdx: index('idx_webhook_deliveries_processing_heartbeat')
      .on(table.processingHeartbeatAt, table.id)
      .where(sql`outcome = 'processing' AND processing_token IS NOT NULL`),
    queuedIdx: index('idx_webhook_deliveries_queued')
      .on(table.executionId)
      .where(sql`outcome = 'queued'`),
  })
);

export type WebhookDeliveryRow = typeof webhookDeliveries.$inferSelect;
export type NewWebhookDeliveryRow = typeof webhookDeliveries.$inferInsert;

// =============================================================================
// Agent email triggers (prototype). Address: agent+<address_key>@agents.<BASE_DOMAIN>
// =============================================================================
export const triggerEmailConfigs = sqliteTable('trigger_email_configs', {
  triggerId: text('trigger_id')
    .primaryKey()
    .references(() => triggers.id, { onDelete: 'cascade' }),
  addressKey: text('address_key').notNull().unique(),
  allowedSendersJson: text('allowed_senders_json').notNull().default('[]'),
  createdAt: text('created_at')
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text('updated_at')
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
});

export type TriggerEmailConfigRow = typeof triggerEmailConfigs.$inferSelect;

/**
 * Inbound dedupe and durable intake, and outbound reply accounting. An inbound row keeps the
 * parsed email (payload_json, the body capped by agentEmail.maxBodyChars) only until the email
 * is accepted or given up on; attachments are summarized, never stored.
 */
export const triggerEmailMessages = sqliteTable(
  'trigger_email_messages',
  {
    id: text('id').primaryKey(),
    triggerId: text('trigger_id')
      .notNull()
      .references(() => triggers.id, { onDelete: 'cascade' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    triggerExecutionId: text('trigger_execution_id'),
    direction: text('direction').notNull(),
    status: text('status').notNull(),
    reason: text('reason'),
    messageId: text('message_id'),
    referencesHeader: text('references_header'),
    fromAddress: text('from_address').notNull(),
    toAddress: text('to_address').notNull(),
    subject: text('subject').notNull().default(''),
    rawSize: integer('raw_size'),
    providerMessageId: text('provider_message_id'),
    leaseExpiresAt: text('lease_expires_at'),
    /** Inbound only: what the prompt needs, kept until the email is accepted or given up on. */
    payloadJson: text('payload_json'),
    attempts: integer('attempts').notNull().default(0),
    /** Inbound only: when a failed attempt may be retried. */
    availableAt: text('available_at'),
    /** Inbound only: the attempt that currently owns the row; fences its writes. */
    leaseToken: text('lease_token'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    deleteTriggerIdIdx: index('idx_delete_trigger_email_messages_trigger_id').on(table.triggerId),
    deleteProjectIdIdx: index('idx_delete_trigger_email_messages_project_id').on(table.projectId),
    inboundUnique: uniqueIndex('idx_trigger_email_messages_inbound')
      .on(table.triggerId, table.messageId)
      .where(sql`direction = 'inbound'`),
    executionIdx: index('idx_trigger_email_messages_execution').on(
      table.triggerExecutionId,
      table.direction
    ),
    dueIdx: index('idx_trigger_email_messages_due')
      .on(table.status, table.availableAt)
      .where(sql`direction = 'inbound'`),
  })
);

export type TriggerEmailMessageRow = typeof triggerEmailMessages.$inferSelect;

// =============================================================================
// Project Event Source Outbox (producer-side admission retry ledger)
// =============================================================================
export const projectEventSourceOutbox = sqliteTable(
  'project_event_source_outbox',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    eventType: text('event_type').notNull(),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    deliveryKey: text('delivery_key').notNull(),
    payloadFingerprint: text('payload_fingerprint').notNull(),
    eventPayloadJson: text('event_payload_json').notNull(),
    state: text('state').notNull().default('pending'),
    attemptCount: integer('attempt_count').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull(),
    nextAttemptAt: text('next_attempt_at').notNull(),
    processingLeaseExpiresAt: text('processing_lease_expires_at'),
    claimToken: text('claim_token'),
    claimedAt: text('claimed_at'),
    expiresAt: text('expires_at').notNull(),
    admittedEventId: text('admitted_event_id'),
    admissionOutcome: text('admission_outcome'),
    lastError: text('last_error'),
    credentialLimitWindowType: text('credential_limit_window_type'),
    credentialLimitObservedAt: integer('credential_limit_observed_at'),
    terminalizedAt: text('terminalized_at'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    deliveryUnique: uniqueIndex('idx_project_event_source_outbox_delivery').on(
      table.projectId,
      table.source,
      table.deliveryKey
    ),
    dueIdx: index('idx_project_event_source_outbox_due').on(
      table.state,
      table.nextAttemptAt,
      table.id
    ),
    processingLeaseIdx: index('idx_project_event_source_outbox_processing_lease').on(
      table.state,
      table.processingLeaseExpiresAt,
      table.id
    ),
    activeExpiryIdx: index('idx_project_event_source_outbox_active_expiry').on(
      table.state,
      table.expiresAt,
      table.id
    ),
    activeCapacityIdx: index('idx_project_event_source_outbox_active_capacity').on(
      table.projectId,
      table.source,
      table.state,
      table.expiresAt,
      table.id
    ),
    activeAttemptsIdx: index('idx_project_event_source_outbox_active_attempts').on(
      table.state,
      table.attemptCount,
      table.id
    ),
    exhaustedReadyIdx: index('idx_project_event_source_outbox_exhausted_ready').on(
      table.state,
      sql`(attempt_count >= max_attempts)`,
      table.processingLeaseExpiresAt,
      table.id
    ),
    terminalRetentionIdx: index('idx_project_event_source_outbox_terminal_retention').on(
      table.state,
      table.terminalizedAt,
      table.id
    ),
    projectSubjectIdx: index('idx_project_event_source_outbox_project_subject').on(
      table.projectId,
      table.subjectType,
      table.subjectId,
      table.state
    ),
    credentialLimitActiveIdx: index('idx_project_event_source_outbox_credential_limit_active')
      .on(
        table.projectId,
        table.source,
        table.subjectId,
        table.credentialLimitWindowType,
        table.state,
        table.credentialLimitObservedAt,
        table.id
      )
      .where(
        sql`credential_limit_window_type IS NOT NULL AND credential_limit_observed_at IS NOT NULL`
      ),
  })
);

export type ProjectEventSourceOutboxRow = typeof projectEventSourceOutbox.$inferSelect;
export type NewProjectEventSourceOutboxRow = typeof projectEventSourceOutbox.$inferInsert;

// =============================================================================
// Platform Credentials (admin-managed fallback keys)
//
// Unlike user `credentials`, these are shared across all users and managed by
// admins. They serve as fallbacks when a user doesn't have their own credential
// for a given provider or agent type. Encrypted with PLATFORM_CREDENTIAL_ENCRYPTION_KEY
// (falls back to ENCRYPTION_KEY if not set).
//
// createdBy uses a bare FK reference (no onDelete) because deleting the admin
// who created the credential should NOT remove a credential that serves all users.
// =============================================================================
export const platformCredentials = sqliteTable(
  'platform_credentials',
  {
    id: text('id').primaryKey(),
    credentialType: text('credential_type').notNull(), // 'cloud-provider' | 'agent-api-key'
    /** Null for agent-api-key type. Set to a supported provider id for cloud-provider type. */
    provider: text('provider'),
    /** Null for cloud-provider type. Set to 'claude-code' | 'openai-codex' for agent-api-key type. */
    agentType: text('agent_type'),
    credentialKind: text('credential_kind').notNull().default('api-key'), // 'api-key' | 'oauth-token'
    label: text('label').notNull(),
    /** AES-256-GCM ciphertext (base64). Decrypt via `services/encryption.ts:decrypt()`. */
    encryptedToken: text('encrypted_token').notNull(),
    /** AES-256-GCM initialization vector (base64, 12 bytes random per encryption). */
    iv: text('iv').notNull(),
    isEnabled: integer('is_enabled', { mode: 'boolean' }).notNull().default(true),
    /** Admin user who created this credential. Bare FK — no onDelete to preserve shared credentials. */
    createdBy: text('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    /** Admin user who most recently rotated this credential. */
    updatedBy: text('updated_by').references(() => users.id),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    typeProviderIdx: index('idx_platform_credentials_type_provider')
      .on(table.credentialType, table.provider)
      .where(sql`credential_type = 'cloud-provider'`),
    typeAgentIdx: index('idx_platform_credentials_type_agent')
      .on(table.credentialType, table.agentType)
      .where(sql`credential_type = 'agent-api-key'`),
  })
);

export type PlatformCredentialRow = typeof platformCredentials.$inferSelect;
export type NewPlatformCredentialRow = typeof platformCredentials.$inferInsert;

// =============================================================================
// Capacity Pools
// =============================================================================

/**
 * Non-secret identity for something SAM can schedule capacity from. Cloud-provider sources point
 * at canonical credential rows; future registered-runner and instant-runtime sources do not require
 * credentials here.
 */
export const capacitySources = sqliteTable(
  'capacity_sources',
  {
    id: text('id').primaryKey(),
    scope: text('scope').notNull(),
    ownerUserId: text('owner_user_id').references(() => users.id, { onDelete: 'cascade' }),
    ownerProjectId: text('owner_project_id').references(() => projects.id, {
      onDelete: 'cascade',
    }),
    sourceKind: text('source_kind').notNull(),
    provider: text('provider'),
    credentialSource: text('credential_source'),
    credentialId: text('credential_id').references(() => credentials.id, { onDelete: 'cascade' }),
    platformCredentialId: text('platform_credential_id').references(() => platformCredentials.id, {
      onDelete: 'cascade',
    }),
    credentialReference: text('credential_reference'),
    credentialVersion: integer('credential_version'),
    externalSourceRef: text('external_source_ref'),
    authorityGeneration: integer('authority_generation').notNull().default(0),
    sourceGeneration: integer('source_generation').notNull().default(0),
    status: text('status').notNull().default('active'),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    ownerUserIdx: index('idx_capacity_sources_owner_user')
      .on(table.ownerUserId)
      .where(sql`owner_user_id IS NOT NULL`),
    ownerProjectIdx: index('idx_capacity_sources_owner_project')
      .on(table.ownerProjectId)
      .where(sql`owner_project_id IS NOT NULL`),
    credentialIdx: index('idx_capacity_sources_credential')
      .on(table.credentialId)
      .where(sql`credential_id IS NOT NULL`),
    platformCredentialIdx: index('idx_capacity_sources_platform_credential')
      .on(table.platformCredentialId)
      .where(sql`platform_credential_id IS NOT NULL`),
    scopeGenerationIdx: index('idx_capacity_sources_scope_generation').on(
      table.scope,
      table.ownerUserId,
      table.ownerProjectId,
      table.sourceGeneration
    ),
    authorityGenerationIdx: index('idx_capacity_sources_authority_generation').on(
      table.authorityGeneration
    ),
  })
);

/**
 * Product-neutral pool policy. V1 resolves at most one default pool per scope using
 * project -> user -> installation precedence; multiple rows and fallback links support future waves.
 */
export const capacityPools = sqliteTable(
  'capacity_pools',
  {
    id: text('id').primaryKey(),
    scope: text('scope').notNull(),
    ownerUserId: text('owner_user_id').references(() => users.id, { onDelete: 'cascade' }),
    ownerProjectId: text('owner_project_id').references(() => projects.id, {
      onDelete: 'cascade',
    }),
    name: text('name').notNull(),
    isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
    revision: integer('revision').notNull().default(1),
    status: text('status').notNull().default('active'),
    configurationState: text('configuration_state').notNull().default('configured-ready'),
    strategy: text('strategy').notNull().default('balanced'),
    /** Candidate ordering used when provisioning deployment-role nodes. */
    deploymentStrategy: text('deployment_strategy').notNull().default('smallest-fit'),
    exhaustionPolicy: text('exhaustion_policy').notNull().default('queue'),
    maxNodes: integer('max_nodes').notNull().default(3),
    lastReconciledAt: text('last_reconciled_at'),
    /**
     * Digest of the pool's selection-affecting candidate state. Reconciliation bumps
     * `revision` only when this changes, so an identical catalog refresh is stable while a
     * ranking-affecting change (e.g. two comparable offerings swapping cheapest position)
     * invalidates prior placement authority. NULL = not yet computed.
     */
    selectionDigest: text('selection_digest'),
    /** Last complete validated publication; unfinished refreshes do not revoke this proof. */
    catalogPublishedAt: text('catalog_published_at'),
    /**
     * Provider order: JSON array of capacity source ids, most preferred first. NULL = all
     * sources equal (the behaviour before ordering existed). Rank governs new VMs only;
     * reuse of a running node never depends on it, so editing it does not bump `revision`.
     */
    sourceOrderJson: text('source_order_json'),
    /**
     * Accounts switched off in this pool: JSON array of capacity source ids. NULL = all on.
     * Their candidates keep their statuses but are never placed (new VMs or reuse). Like the
     * provider order, editing it does not bump `revision`; it is fenced on its own value.
     */
    excludedSourceIdsJson: text('excluded_source_ids_json'),
    migrationVersion: text('migration_version'),
    migrationState: text('migration_state').notNull().default('complete'),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    deleteOwnerProjectIdIdx: index('idx_delete_capacity_pools_owner_project_id').on(
      table.ownerProjectId
    ),
    defaultInstallationUnique: uniqueIndex('idx_capacity_pools_default_installation')
      .on(table.scope)
      .where(sql`scope = 'installation' AND is_default = 1`),
    defaultUserUnique: uniqueIndex('idx_capacity_pools_default_user')
      .on(table.ownerUserId)
      .where(sql`scope = 'user' AND is_default = 1`),
    defaultProjectUnique: uniqueIndex('idx_capacity_pools_default_project')
      .on(table.ownerProjectId)
      .where(sql`scope = 'project' AND is_default = 1`),
    scopeStatusIdx: index('idx_capacity_pools_scope_status').on(table.scope, table.status),
    migrationStateIdx: index('idx_capacity_pools_migration_state').on(
      table.migrationState,
      table.isDefault
    ),
    configurationStateIdx: index('idx_capacity_pools_configuration_state').on(
      table.configurationState
    ),
  })
);

/** Candidate capacity entries ranked within a pool. */
export const capacityPoolCandidates = sqliteTable(
  'capacity_pool_candidates',
  {
    id: text('id').primaryKey(),
    poolId: text('pool_id')
      .notNull()
      .references(() => capacityPools.id, { onDelete: 'cascade' }),
    capacitySourceId: text('capacity_source_id')
      .notNull()
      .references(() => capacitySources.id, { onDelete: 'cascade' }),
    provider: text('provider'),
    location: text('location'),
    workloadRole: text('workload_role').notNull().default('workspace'),
    runtime: text('runtime'),
    machineClass: text('machine_class'),
    machineSize: text('machine_size'),
    /** Provider-native instance type/SKU selected by this candidate. */
    providerInstanceType: text('provider_instance_type'),
    providerInstanceSku: text('provider_instance_sku'),
    providerInstanceDisplayName: text('provider_instance_display_name'),
    /** Normalized concrete offering capacity and price metadata. */
    providerInstanceVcpuCount: integer('provider_instance_vcpu_count'),
    providerInstanceMemoryMb: integer('provider_instance_memory_mb'),
    providerInstanceDiskGb: integer('provider_instance_disk_gb'),
    providerInstanceBootDiskSizeGb: integer('provider_instance_boot_disk_size_gb'),
    providerInstanceImage: text('provider_instance_image'),
    providerInstanceArchitecture: text('provider_instance_architecture'),
    providerInstancePriceDisplay: text('provider_instance_price_display'),
    providerInstancePriceCurrency: text('provider_instance_price_currency'),
    providerInstancePriceMonthlyCents: integer('provider_instance_price_monthly_cents'),
    providerInstancePriceHourlyMicros: integer('provider_instance_price_hourly_micros'),
    providerInstanceCatalogSource: text('provider_instance_catalog_source'),
    providerInstanceCatalogLastSeenAt: text('provider_instance_catalog_last_seen_at'),
    catalogAvailability: text('catalog_availability').notNull().default('available'),
    catalogUnavailableAt: text('catalog_unavailable_at'),
    catalogReturnedAt: text('catalog_returned_at'),
    catalogGeneration: integer('catalog_generation').notNull().default(0),
    authorityGeneration: integer('authority_generation').notNull().default(0),
    priority: integer('priority').notNull().default(0),
    candidateOrder: integer('candidate_order').notNull().default(0),
    status: text('status').notNull().default('active'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    poolStatusOrderIdx: index('idx_capacity_pool_candidates_pool_status_order').on(
      table.poolId,
      table.status,
      table.priority,
      table.candidateOrder
    ),
    sourceIdx: index('idx_capacity_pool_candidates_source').on(table.capacitySourceId),
    catalogAvailabilityIdx: index('idx_capacity_pool_candidates_catalog_availability').on(
      table.catalogAvailability
    ),
    sourceGenerationIdx: index('idx_capacity_pool_candidates_source_generation').on(
      table.capacitySourceId,
      table.catalogGeneration
    ),
    authorityGenerationIdx: index('idx_capacity_pool_candidates_authority_generation').on(
      table.capacitySourceId,
      table.authorityGeneration
    ),
  })
);

/** Durable replacement rows; placement reads only capacityPoolCandidates. */
export const capacityPoolCandidateStaging = sqliteTable(
  'capacity_pool_candidate_staging',
  {
    id: text('id').primaryKey(),
    poolId: text('pool_id')
      .notNull()
      .references(() => capacityPools.id, { onDelete: 'cascade' }),
    capacitySourceId: text('capacity_source_id')
      .notNull()
      .references(() => capacitySources.id, { onDelete: 'cascade' }),
    digest: text('digest').notNull(),
    ordinal: integer('ordinal').notNull(),
    generation: integer('generation').notNull(),
    primaryId: text('primary_id').notNull(),
    provider: text('provider'),
    location: text('location'),
    workloadRole: text('workload_role').notNull().default('workspace'),
    runtime: text('runtime'),
    machineClass: text('machine_class'),
    machineSize: text('machine_size'),
    /** Provider-native instance type/SKU selected by this candidate. */
    providerInstanceType: text('provider_instance_type'),
    providerInstanceSku: text('provider_instance_sku'),
    providerInstanceDisplayName: text('provider_instance_display_name'),
    /** Normalized concrete offering capacity and price metadata. */
    providerInstanceVcpuCount: integer('provider_instance_vcpu_count'),
    providerInstanceMemoryMb: integer('provider_instance_memory_mb'),
    providerInstanceDiskGb: integer('provider_instance_disk_gb'),
    providerInstanceBootDiskSizeGb: integer('provider_instance_boot_disk_size_gb'),
    providerInstanceImage: text('provider_instance_image'),
    providerInstanceArchitecture: text('provider_instance_architecture'),
    providerInstancePriceDisplay: text('provider_instance_price_display'),
    providerInstancePriceCurrency: text('provider_instance_price_currency'),
    providerInstancePriceMonthlyCents: integer('provider_instance_price_monthly_cents'),
    providerInstancePriceHourlyMicros: integer('provider_instance_price_hourly_micros'),
    providerInstanceCatalogSource: text('provider_instance_catalog_source'),
    providerInstanceCatalogLastSeenAt: text('provider_instance_catalog_last_seen_at'),
    catalogAvailability: text('catalog_availability').notNull().default('available'),
    catalogUnavailableAt: text('catalog_unavailable_at'),
    catalogReturnedAt: text('catalog_returned_at'),
    catalogGeneration: integer('catalog_generation').notNull().default(0),
    authorityGeneration: integer('authority_generation').notNull().default(0),
    priority: integer('priority').notNull().default(0),
    candidateOrder: integer('candidate_order').notNull().default(0),
    status: text('status').notNull().default('active'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    deleteCapacitySourceIdIdx: index(
      'idx_delete_capacity_pool_candidate_staging_capacity_source_id'
    ).on(table.capacitySourceId),
    publicationIdx: index('idx_capacity_candidate_staging_publication').on(
      table.poolId,
      table.capacitySourceId,
      table.digest,
      table.ordinal
    ),
  })
);

/** Durable catalog continuation, independent of the daily credential enumeration sweep. */
export const capacityPoolRefreshes = sqliteTable(
  'capacity_pool_refreshes',
  {
    poolId: text('pool_id').primaryKey(),
    scope: text('scope').notNull(),
    ownerUserId: text('owner_user_id').references(() => users.id, { onDelete: 'cascade' }),
    ownerProjectId: text('owner_project_id').references(() => projects.id, { onDelete: 'cascade' }),
    state: text('state').notNull().default('pending'),
    generation: integer('generation').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    startedAt: integer('started_at').notNull(),
    deadlineAt: integer('deadline_at').notNull(),
    nextAttemptAt: integer('next_attempt_at').notNull(),
    lastSuccessAt: integer('last_success_at'),
    lastError: text('last_error'),
  },
  (table) => ({
    deleteOwnerProjectIdIdx: index('idx_delete_capacity_pool_refreshes_owner_project_id').on(
      table.ownerProjectId
    ),
    dueIdx: index('idx_capacity_pool_refreshes_due').on(table.state, table.nextAttemptAt),
  })
);

/** Future fallback-chain edges between pools. No current scheduler behavior reads this table. */
export const capacityPoolFallbacks = sqliteTable(
  'capacity_pool_fallbacks',
  {
    poolId: text('pool_id')
      .notNull()
      .references(() => capacityPools.id, { onDelete: 'cascade' }),
    fallbackPoolId: text('fallback_pool_id')
      .notNull()
      .references(() => capacityPools.id, { onDelete: 'cascade' }),
    fallbackOrder: integer('fallback_order').notNull().default(0),
    condition: text('condition'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    deleteFallbackPoolIdIdx: index('idx_delete_capacity_pool_fallbacks_fallback_pool_id').on(
      table.fallbackPoolId
    ),
    pk: primaryKey({ columns: [table.poolId, table.fallbackPoolId] }),
    orderUnique: uniqueIndex('idx_capacity_pool_fallbacks_order').on(
      table.poolId,
      table.fallbackOrder
    ),
  })
);

export type CapacityPoolRefresh = typeof capacityPoolRefreshes.$inferSelect;
export type CapacitySource = typeof capacitySources.$inferSelect;
export type NewCapacitySource = typeof capacitySources.$inferInsert;
export type CapacityPool = typeof capacityPools.$inferSelect;
export type NewCapacityPool = typeof capacityPools.$inferInsert;
export type CapacityPoolCandidate = typeof capacityPoolCandidates.$inferSelect;
export type NewCapacityPoolCandidate = typeof capacityPoolCandidates.$inferInsert;
export type CapacityPoolFallback = typeof capacityPoolFallbacks.$inferSelect;
export type NewCapacityPoolFallback = typeof capacityPoolFallbacks.$inferInsert;

// =============================================================================
// Compute Usage
// =============================================================================

/** Tracks workspace usage events that are aggregated to node-billed vCPU-hours for metering and quota enforcement. */
export const computeUsage = sqliteTable(
  'compute_usage',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Soft reference — no FK. Workspace/node may be destroyed while usage records are retained for billing. */
    workspaceId: text('workspace_id').notNull(),
    /** Soft reference — no FK. See workspaceId comment. */
    nodeId: text('node_id').notNull(),
    serverType: text('server_type').notNull(),
    vcpuCount: integer('vcpu_count').notNull(),
    providerInstanceType: text('provider_instance_type'),
    providerInstanceVcpuCount: integer('provider_instance_vcpu_count'),
    providerInstanceMemoryMb: integer('provider_instance_memory_mb'),
    providerInstanceDiskGb: integer('provider_instance_disk_gb'),
    providerInstanceBootDiskSizeGb: integer('provider_instance_boot_disk_size_gb'),
    providerInstanceImage: text('provider_instance_image'),
    providerInstanceArchitecture: text('provider_instance_architecture'),
    observedProviderInstanceType: text('observed_provider_instance_type'),
    observedProviderInstanceVcpuCount: integer('observed_provider_instance_vcpu_count'),
    observedProviderInstanceMemoryMb: integer('observed_provider_instance_memory_mb'),
    observedProviderInstanceDiskGb: integer('observed_provider_instance_disk_gb'),
    observedHardwareJson: text('observed_hardware_json'),
    observedHardwareSource: text('observed_hardware_source'),
    providerInstancePriceDisplay: text('provider_instance_price_display'),
    providerInstancePriceCurrency: text('provider_instance_price_currency'),
    providerInstancePriceMonthlyCents: integer('provider_instance_price_monthly_cents'),
    providerInstancePriceHourlyMicros: integer('provider_instance_price_hourly_micros'),
    credentialSource: text('credential_source').notNull().default('user'),
    startedAt: text('started_at').notNull(),
    /** ISO-8601 timestamp. Null while workspace is still running (open-ended usage record). */
    endedAt: text('ended_at'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    userPeriodIdx: index('idx_compute_usage_user_period').on(table.userId, table.startedAt),
    workspaceIdx: index('idx_compute_usage_workspace').on(table.workspaceId),
  })
);

export type ComputeUsageRow = typeof computeUsage.$inferSelect;
export type NewComputeUsageRow = typeof computeUsage.$inferInsert;

// =============================================================================
// Compute Quotas
// =============================================================================

/** Platform-wide default quota (singleton row). Null limit means unlimited. */
export const defaultQuotas = sqliteTable('default_quotas', {
  id: text('id').primaryKey(),
  /** Null = unlimited. Applies to all users who don't have a per-user override in userQuotas. */
  monthlyVcpuHoursLimit: real('monthly_vcpu_hours_limit'),
  updatedAt: text('updated_at')
    .notNull()
    .default(sql`(datetime('now'))`),
  /** Admin who last updated. Bare FK — no onDelete to preserve audit trail. */
  updatedBy: text('updated_by')
    .notNull()
    .references(() => users.id),
});

export type DefaultQuotaRow = typeof defaultQuotas.$inferSelect;

/** Per-user quota overrides set by admin. Takes precedence over defaultQuotas. */
export const userQuotas = sqliteTable('user_quotas', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: 'cascade' }), // Cascade — quota meaningless without the user
  /** Null = unlimited (overrides any default limit). */
  monthlyVcpuHoursLimit: real('monthly_vcpu_hours_limit'),
  updatedAt: text('updated_at')
    .notNull()
    .default(sql`(datetime('now'))`),
  /** Admin who last updated. Bare FK — no onDelete to preserve audit trail. */
  updatedBy: text('updated_by')
    .notNull()
    .references(() => users.id),
});

export type UserQuotaRow = typeof userQuotas.$inferSelect;

// The `trial_waitlist` and `trials` tables (migrations 0043, 0044) belonged to the retired
// anonymous-trial product. They stay in D1 as history (migration safety forbids DROP TABLE);
// no code reads or writes them, so they have no Drizzle definitions.

// =============================================================================
// Session Summaries (D1 read-optimized index for cross-project session queries)
// =============================================================================

export const sessionSummaries = sqliteTable(
  'session_summaries',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('active'),
    topic: text('topic'),
    taskId: text('task_id'),
    workspaceId: text('workspace_id'),
    messageCount: integer('message_count').notNull().default(0),
    startedAt: integer('started_at').notNull(),
    lastMessageAt: integer('last_message_at'),
    agentCompletedAt: integer('agent_completed_at'),
    endedAt: integer('ended_at'),
    updatedAt: integer('updated_at').notNull(),
    /**
     * Session creator. `userId` above is the PROJECT OWNER, not the creator, so
     * it cannot answer `scope=my` / `isMine` on a shared project.
     */
    createdByUserId: text('created_by_user_id'),
    /** Mirrors `chat_sessions.created_at`; distinct from `startedAt`. */
    createdAt: integer('created_at'),
    /** Serialized `getAttentionSummary()` result for the newest unresolved marker. */
    attentionJson: text('attention_json'),
    /** When the DO last wrote this row — the freshness signal, not session activity. */
    syncedAt: integer('synced_at'),
    /** Next time the terminal-ledger repair sweep may reconsider this D1 index row. */
    terminalReconcileDeferredUntil: integer('terminal_reconcile_deferred_until'),
    /** Machine-readable reason this row was deferred by the terminal-ledger repair sweep. */
    terminalReconcileDeferReason: text('terminal_reconcile_defer_reason'),
  },
  (table) => ({
    userRecentIdx: index('idx_session_summaries_user_recent').on(
      table.userId,
      table.status,
      table.updatedAt
    ),
    projectIdx: index('idx_session_summaries_project').on(table.projectId, table.updatedAt),
    /** A task's chat (migration 0255; the Overview brief's failed chats). */
    taskIdx: index('idx_session_summaries_task').on(table.taskId),
    projectCreatorIdx: index('idx_session_summaries_project_creator').on(
      table.projectId,
      table.createdByUserId,
      table.updatedAt
    ),
    /** The inbox's open-question read (migration 0245). */
    openAttentionIdx: index('idx_session_summaries_open_attention')
      .on(table.projectId, table.createdByUserId)
      .where(sql`attention_json IS NOT NULL`),
    archiveRankIdx: index('idx_session_summaries_archive_rank')
      .on(
        sql`${table.messageCount} DESC`,
        table.updatedAt,
        table.id,
        table.projectId,
        table.endedAt
      )
      .where(sql`status IN ('stopped', 'failed') AND ended_at IS NOT NULL`),
    terminalReconcileIdx: index('idx_session_summaries_terminal_reconcile').on(
      table.status,
      table.terminalReconcileDeferredUntil,
      table.updatedAt,
      table.id
    ),
  })
);

export type SessionSummaryRow = typeof sessionSummaries.$inferSelect;
export type NewSessionSummaryRow = typeof sessionSummaries.$inferInsert;

/**
 * Per-project coverage record for `session_summaries` — the gate that decides
 * whether a per-project session list may be answered from D1 instead of the
 * ProjectData DO.
 *
 * D1 is an eventually-consistent index, so it may only serve a read it can
 * prove is equivalent: `complete` records whether the sync captured every
 * session (it is capped), `sessionCount` is how many the DO held at sync time,
 * and `syncedAt` bounds staleness. Anything missing or stale means fall back to
 * the DO rather than guess.
 */
export const sessionIndexCoverage = sqliteTable('session_index_coverage', {
  projectId: text('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  syncedAt: integer('synced_at').notNull(),
  sessionCount: integer('session_count').notNull().default(0),
  complete: integer('complete').notNull().default(0),
  backfillCursorUpdatedAt: integer('backfill_cursor_updated_at'),
  backfillCursorId: text('backfill_cursor_id'),
  backfillStartedAt: integer('backfill_started_at'),
  backfillCompletedAt: integer('backfill_completed_at'),
});

export type SessionIndexCoverageRow = typeof sessionIndexCoverage.$inferSelect;

export const projectDataArchiveCircuitBreakers = sqliteTable(
  'project_data_archive_circuit_breakers',
  {
    projectId: text('project_id')
      .primaryKey()
      .references(() => projects.id, { onDelete: 'cascade' }),
    state: text('state', { enum: ['closed', 'open', 'frozen'] })
      .notNull()
      .default('closed'),
    reason: text('reason'),
    openedAt: integer('opened_at'),
    updatedAt: integer('updated_at').notNull(),
  }
);

export type ProjectDataArchiveCircuitBreakerRow =
  typeof projectDataArchiveCircuitBreakers.$inferSelect;

export const projectDataArchiveGlobalSweepCadence = sqliteTable(
  'project_data_archive_global_sweep_cadence',
  {
    sweepName: text('sweep_name', {
      enum: ['archive_sharding_global_sweep'],
    }).primaryKey(),
    lastStartedAt: integer('last_started_at'),
    lastCompletedAt: integer('last_completed_at'),
    nextEligibleAt: integer('next_eligible_at').notNull().default(0),
    lastStatus: text('last_status', {
      enum: ['never', 'running', 'succeeded', 'failed', 'partial'],
    })
      .notNull()
      .default('never'),
    lastSkipReason: text('last_skip_reason'),
    lastError: text('last_error'),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: integer('lease_expires_at'),
    runCount: integer('run_count').notNull().default(0),
    /**
     * Consecutive sweeps that journaled nothing because EVERY candidate they considered cost
     * more than the whole daily write allowance. Non-zero means the sweep is stuck rather than
     * idle; at `PROJECT_DATA_ARCHIVE_BUDGET_STALL_ALERT_SWEEPS` it flips `lastStatus` to
     * `partial`. Added by migration `0156`.
     */
    consecutiveBudgetStalls: integer('consecutive_budget_stalls').notNull().default(0),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    nextEligibleIdx: index('idx_project_data_archive_global_sweep_cadence_next_eligible').on(
      table.nextEligibleAt
    ),
  })
);

export type ProjectDataArchiveGlobalSweepCadenceRow =
  typeof projectDataArchiveGlobalSweepCadence.$inferSelect;

export const projectDataStorageReliefPreflights = sqliteTable(
  'project_data_storage_relief_preflights',
  {
    planId: text('plan_id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    status: text('status', { enum: ['running', 'complete', 'truncated', 'failed'] })
      .notNull()
      .default('running'),
    cutoffCreatedAt: integer('cutoff_created_at').notNull(),
    configJson: text('config_json').notNull(),
    cursorJson: text('cursor_json'),
    batchesStarted: integer('batches_started').notNull().default(0),
    rowsExamined: integer('rows_examined').notNull().default(0),
    eligibleRows: integer('eligible_rows').notNull().default(0),
    eligibleBytes: integer('eligible_bytes').notNull().default(0),
    legacyOversizedRows: integer('legacy_oversized_rows').notNull().default(0),
    legacyOversizedBytes: integer('legacy_oversized_bytes').notNull().default(0),
    rearchivableOversizedRows: integer('rearchivable_oversized_rows').notNull().default(0),
    rearchivableOversizedBytes: integer('rearchivable_oversized_bytes').notNull().default(0),
    oversizedRows: integer('oversized_rows').notNull().default(0),
    oversizedBytes: integer('oversized_bytes').notNull().default(0),
    archivedRows: integer('archived_rows').notNull().default(0),
    skippedRows: integer('skipped_rows').notNull().default(0),
    sessionCount: integer('session_count').notNull().default(0),
    sessionsJson: text('sessions_json').notNull().default('{}'),
    sessionsSha256: text('sessions_sha256'),
    targetBatchesJson: text('target_batches_json').notNull().default('[]'),
    targetManifestKey: text('target_manifest_key'),
    targetManifestBytes: integer('target_manifest_bytes'),
    targetManifestSha256: text('target_manifest_sha256'),
    databaseSizeBytes: integer('database_size_bytes'),
    nextEligibleAt: integer('next_eligible_at').notNull().default(0),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: integer('lease_expires_at'),
    startedAt: integer('started_at').notNull(),
    completedAt: integer('completed_at'),
    lastError: text('last_error'),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    projectStatusIdx: index('idx_project_data_storage_relief_preflights_project_status').on(
      table.projectId,
      table.status,
      table.updatedAt
    ),
    nextEligibleIdx: index('idx_project_data_storage_relief_preflights_next_eligible').on(
      table.status,
      table.nextEligibleAt
    ),
  })
);

export type ProjectDataStorageReliefPreflightRow =
  typeof projectDataStorageReliefPreflights.$inferSelect;

export const projectDataArchiveUnusedReservations = sqliteTable(
  'project_data_archive_unused_reservations',
  {
    reservationId: text('reservation_id').primaryKey(),
    windowStartedAt: integer('window_started_at').notNull(),
    estimatedWrites: integer('estimated_writes').notNull(),
    released: integer('released').notNull().default(0),
  },
  (table) => ({
    windowIdx: index('idx_archive_unused_reservation_window').on(table.windowStartedAt),
  })
);

export const projectDataArchiveWriteBudget = sqliteTable('project_data_archive_write_budget', {
  id: text('id').primaryKey(),
  windowStartedAt: integer('window_started_at').notNull(),
  reservedWrites: integer('reserved_writes').notNull(),
});

export const projectDataArchiveMigrations = sqliteTable(
  'project_data_archive_migrations',
  {
    migrationId: text('migration_id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    storageFormat: text('storage_format', { enum: ['sqlite-v1', 'r2-gzip-v1'] })
      .notNull()
      .default('sqlite-v1'),
    state: text('state', {
      enum: [
        'candidate',
        'leased',
        'intent_prepared',
        'target_prepared',
        'copying',
        'target_sealed',
        'recovery_manifest_persisted',
        'source_deleted',
        'published',
        'failed',
        'poisoned',
        'frozen',
      ],
    }).notNull(),
    sourceOwnerName: text('source_owner_name').notNull(),
    targetOwnerName: text('target_owner_name').notNull(),
    sourceGeneration: integer('source_generation').notNull().default(0),
    targetGeneration: integer('target_generation').notNull(),
    sourceIntentToken: text('source_intent_token'),
    terminalVersionSha256: text('terminal_version_sha256'),
    targetAggregateSha256: text('target_aggregate_sha256'),
    r2ManifestKey: text('r2_manifest_key'),
    leaseOwner: text('lease_owner'),
    leaseEpoch: integer('lease_epoch').notNull().default(0),
    leaseExpiresAt: integer('lease_expires_at'),
    attemptCount: integer('attempt_count').notNull().default(0),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    candidateAt: integer('candidate_at'),
    intentPreparedAt: integer('intent_prepared_at'),
    targetPreparedAt: integer('target_prepared_at'),
    copyingStartedAt: integer('copying_started_at'),
    targetSealedAt: integer('target_sealed_at'),
    recoveryManifestPersistedAt: integer('recovery_manifest_persisted_at'),
    sourceDeletedAt: integer('source_deleted_at'),
    publishedAt: integer('published_at'),
    poisonedAt: integer('poisoned_at'),
    frozenAt: integer('frozen_at'),
    /**
     * 1 until the flipped session's root rows are confirmed reclaimed (migration 0237). The
     * start-of-tick reclaim pass visits only projects with a flagged flipped row.
     */
    reclaimPending: integer('reclaim_pending').notNull().default(1),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    stateLeaseIdx: index('idx_project_data_archive_migrations_state_lease').on(
      table.state,
      table.leaseExpiresAt,
      table.updatedAt
    ),
    projectStateIdx: index('idx_project_data_archive_migrations_project_state').on(
      table.projectId,
      table.state,
      table.updatedAt
    ),
    sessionRefusalIdx: index('idx_archive_migrations_session_refusal').on(
      table.projectId,
      table.sessionId,
      table.state,
      table.errorCode,
      table.updatedAt
    ),
    sessionIdx: index('idx_project_data_archive_migrations_session').on(
      table.projectId,
      table.sessionId,
      table.state
    ),
    reclaimPendingIdx: index('idx_archive_migrations_reclaim_pending')
      .on(table.projectId, table.state)
      .where(sql`reclaim_pending = 1`),
  })
);

export type ProjectDataArchiveMigrationRow = typeof projectDataArchiveMigrations.$inferSelect;

export const projectDataArchiveCopyCheckpoints = sqliteTable(
  'project_data_archive_copy_checkpoints',
  {
    migrationId: text('migration_id')
      .notNull()
      .references(() => projectDataArchiveMigrations.migrationId, { onDelete: 'cascade' }),
    tableName: text('table_name', {
      enum: ['chat_messages', 'chat_messages_grouped', 'tool_payload_archives'],
    }).notNull(),
    storageFormat: text('storage_format', { enum: ['sqlite-v1', 'r2-gzip-v1'] }).notNull(),
    chunkRows: integer('chunk_rows').notNull(),
    chunkBytes: integer('chunk_bytes').notNull(),
    nextOrdinal: integer('next_ordinal').notNull().default(0),
    sourceCursor: text('source_cursor'),
    complete: integer('complete').notNull().default(0),
    copiedRows: integer('copied_rows').notNull().default(0),
    copiedBytes: integer('copied_bytes').notNull().default(0),
    lastChunkSha256: text('last_chunk_sha256'),
    leaseEpoch: integer('lease_epoch').notNull().default(0),
    lastOperation: text('last_operation'),
    lastOperationId: text('last_operation_id'),
    lastOperationStartedAt: integer('last_operation_started_at'),
    lastOperationCompletedAt: integer('last_operation_completed_at'),
    lastOperationDurationMs: integer('last_operation_duration_ms'),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    primaryKey: primaryKey({ columns: [table.migrationId, table.tableName] }),
    progressIdx: index('idx_project_data_archive_copy_checkpoints_progress').on(
      table.complete,
      table.updatedAt,
      table.migrationId
    ),
  })
);

export type ProjectDataArchiveCopyCheckpointRow =
  typeof projectDataArchiveCopyCheckpoints.$inferSelect;

export const projectDataSessionLocations = sqliteTable(
  'project_data_session_locations',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    locationState: text('location_state', {
      enum: ['root', 'migrating', 'archive_shard', 'frozen'],
    }).notNull(),
    ownerKind: text('owner_kind', { enum: ['root', 'archive_shard'] }).notNull(),
    ownerName: text('owner_name').notNull(),
    generation: integer('generation').notNull(),
    migrationId: text('migration_id').references(() => projectDataArchiveMigrations.migrationId, {
      onDelete: 'set null',
    }),
    sourceOwnerName: text('source_owner_name'),
    targetOwnerName: text('target_owner_name'),
    targetAggregateSha256: text('target_aggregate_sha256'),
    routingSchemaVersion: integer('routing_schema_version').notNull().default(1),
    publishedAt: integer('published_at'),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    deleteMigrationIdIdx: index('idx_delete_project_data_session_locations_migration_id').on(
      table.migrationId
    ),
    pk: primaryKey({ columns: [table.projectId, table.sessionId] }),
    ownerIdx: index('idx_project_data_session_locations_owner').on(
      table.ownerKind,
      table.ownerName,
      table.generation
    ),
    stateIdx: index('idx_project_data_session_locations_state').on(
      table.locationState,
      table.updatedAt
    ),
  })
);

export type ProjectDataSessionLocationRow = typeof projectDataSessionLocations.$inferSelect;

export const projectDataSessionIndexCursors = sqliteTable('project_data_session_index_cursors', {
  projectId: text('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  cursorUpdatedAt: integer('cursor_updated_at'),
  cursorId: text('cursor_id'),
  fullSyncStartedAt: integer('full_sync_started_at'),
  lastProgressAt: integer('last_progress_at'),
  observedSessionCount: integer('observed_session_count').notNull().default(0),
  complete: integer('complete').notNull().default(0),
  updatedAt: integer('updated_at').notNull(),
});

export type ProjectDataSessionIndexCursorRow = typeof projectDataSessionIndexCursors.$inferSelect;

export const projectDataStorageTelemetry = sqliteTable(
  'project_data_storage_telemetry',
  {
    projectId: text('project_id')
      .primaryKey()
      .references(() => projects.id, { onDelete: 'cascade' }),
    measuredAt: integer('measured_at').notNull(),
    databaseSizeBytes: integer('database_size_bytes').notNull(),
    limitBytes: integer('limit_bytes').notNull(),
    usageRatio: real('usage_ratio').notNull(),
    status: text('status', { enum: ['ok', 'notice', 'warning', 'critical', 'degraded'] }).notNull(),
    growthRateBytesPerDay: real('growth_rate_bytes_per_day'),
    estimatedDaysToLimit: real('estimated_days_to_limit'),
    cleanupHealth: text('cleanup_health', {
      enum: ['not_needed', 'running', 'target_reached', 'target_unreachable', 'failed'],
    }),
    reclaimableBytes: integer('reclaimable_bytes'),
    categoryBreakdownJson: text('category_breakdown_json'),
    lastAlarmAt: integer('last_alarm_at'),
    lastAlertAt: integer('last_alert_at'),
    lastAlertStatus: text('last_alert_status', {
      enum: ['ok', 'notice', 'warning', 'critical', 'degraded'],
    }),
    lastAlertReason: text('last_alert_reason'),
    lastPurgeAt: integer('last_purge_at'),
    lastPurgeReason: text('last_purge_reason'),
    lastPurgeRows: integer('last_purge_rows'),
    lastPurgeDatabaseSizeBytes: integer('last_purge_database_size_bytes'),
    lastError: text('last_error'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    statusIdx: index('idx_project_data_storage_telemetry_status').on(
      table.status,
      table.usageRatio,
      table.measuredAt
    ),
    measuredAtIdx: index('idx_project_data_storage_telemetry_measured_at').on(table.measuredAt),
  })
);

export type ProjectDataStorageTelemetryRow = typeof projectDataStorageTelemetry.$inferSelect;

export const projectDataStorageTelemetryHistory = sqliteTable(
  'project_data_storage_telemetry_history',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    measuredAt: integer('measured_at').notNull(),
    databaseSizeBytes: integer('database_size_bytes').notNull(),
    limitBytes: integer('limit_bytes').notNull(),
    usageRatio: real('usage_ratio').notNull(),
    status: text('status', { enum: ['ok', 'notice', 'warning', 'critical', 'degraded'] }).notNull(),
    growthRateBytesPerDay: real('growth_rate_bytes_per_day'),
    estimatedDaysToLimit: real('estimated_days_to_limit'),
    cleanupHealth: text('cleanup_health', {
      enum: ['not_needed', 'running', 'target_reached', 'target_unreachable', 'failed'],
    }),
    reclaimableBytes: integer('reclaimable_bytes'),
    categoryBreakdownJson: text('category_breakdown_json'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => ({
    projectMeasuredAtIdx: index('idx_project_data_storage_telemetry_history_project_measured').on(
      table.projectId,
      table.measuredAt
    ),
    statusMeasuredAtIdx: index('idx_project_data_storage_telemetry_history_status_measured').on(
      table.status,
      table.measuredAt
    ),
    cleanupHealthMeasuredAtIdx: index(
      'idx_project_data_storage_telemetry_history_cleanup_health_measured'
    ).on(table.cleanupHealth, table.measuredAt),
  })
);

export type ProjectDataStorageTelemetryHistoryRow =
  typeof projectDataStorageTelemetryHistory.$inferSelect;

export const diagnosticIncidents = sqliteTable(
  'diagnostic_incidents',
  {
    id: text('id').primaryKey(),
    platformErrorId: text('platform_error_id').notNull().unique(),
    nodeId: text('node_id').notNull(),
    workspaceId: text('workspace_id'),
    signature: text('signature'),
    deploymentId: text('deployment_id'),
    status: text('status', { enum: ['pending', 'available', 'failed', 'expired'] })
      .notNull()
      .default('pending'),
    occurrenceCount: integer('occurrence_count').notNull().default(1),
    lastSeenAt: text('last_seen_at'),
    artifactCount: integer('artifact_count').notNull().default(0),
    totalBytes: integer('total_bytes').notNull().default(0),
    manifestJson: text('manifest_json'),
    previewJson: text('preview_json'),
    failureReason: text('failure_reason'),
    expiresAt: text('expires_at').notNull(),
    deleteAfter: text('delete_after').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    nodeStatusIdx: index('idx_diagnostic_incidents_node_status').on(
      table.nodeId,
      table.status,
      table.createdAt
    ),
    expiryIdx: index('idx_diagnostic_incidents_expiry').on(table.status, table.expiresAt),
    deleteAfterIdx: index('idx_diagnostic_incidents_delete_after').on(table.deleteAfter),
    signatureDeploymentIdx: uniqueIndex('idx_diagnostic_incidents_signature_deployment')
      .on(table.signature, table.deploymentId)
      .where(sql`${table.signature} IS NOT NULL AND ${table.deploymentId} IS NOT NULL`),
  })
);

export const diagnosticIncidentOccurrences = sqliteTable(
  'diagnostic_incident_occurrences',
  {
    platformErrorId: text('platform_error_id').primaryKey(),
    incidentId: text('incident_id')
      .notNull()
      .references(() => diagnosticIncidents.id, { onDelete: 'cascade' }),
    nodeId: text('node_id').notNull(),
    workspaceId: text('workspace_id'),
    occurredAt: text('occurred_at').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    incidentIdx: index('idx_diagnostic_incident_occurrences_incident').on(
      table.incidentId,
      table.occurredAt
    ),
  })
);

export const diagnosticArtifacts = sqliteTable(
  'diagnostic_artifacts',
  {
    id: text('id').primaryKey(),
    incidentId: text('incident_id')
      .notNull()
      .references(() => diagnosticIncidents.id),
    nodeId: text('node_id').notNull(),
    kind: text('kind').notNull(),
    status: text('status', { enum: ['pending', 'available', 'failed', 'expired'] })
      .notNull()
      .default('pending'),
    objectKey: text('object_key').notNull().unique(),
    contentType: text('content_type').notNull(),
    checksumSha256: text('checksum_sha256'),
    expectedBytes: integer('expected_bytes').notNull().default(0),
    actualBytes: integer('actual_bytes'),
    manifestJson: text('manifest_json'),
    previewJson: text('preview_json'),
    uploadAttempts: integer('upload_attempts').notNull().default(0),
    uploadLeaseId: text('upload_lease_id'),
    uploadLeaseExpiresAt: text('upload_lease_expires_at'),
    failureReason: text('failure_reason'),
    expiresAt: text('expires_at').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    incidentKindUnique: uniqueIndex('idx_diagnostic_artifacts_incident_kind').on(
      table.incidentId,
      table.kind
    ),
    incidentStatusIdx: index('idx_diagnostic_artifacts_incident_status').on(
      table.incidentId,
      table.status
    ),
    nodeStatusIdx: index('idx_diagnostic_artifacts_node_status').on(
      table.nodeId,
      table.status,
      table.createdAt
    ),
    expiryIdx: index('idx_diagnostic_artifacts_expiry').on(table.status, table.expiresAt),
    pendingExpiryIdx: index('idx_diagnostic_artifacts_pending_expiry')
      .on(table.expiresAt)
      .where(sql`${table.status} <> 'expired'`),
    statusUpdatedIdx: index('idx_diagnostic_artifacts_status_updated').on(
      table.status,
      sql`datetime(${table.updatedAt})`,
      table.id
    ),
  })
);

export const debugDiagnoses = sqliteTable(
  'debug_diagnoses',
  {
    id: text('id').primaryKey(),
    errorId: text('error_id'),
    startTime: text('start_time').notNull(),
    endTime: text('end_time').notNull(),
    diagnosis: text('diagnosis').notNull(),
    model: text('model').notNull(),
    turns: integer('turns').notNull(),
    inputTokens: integer('input_tokens').notNull(),
    outputTokens: integer('output_tokens').notNull(),
    dailyTokensUsed: integer('daily_tokens_used').notNull(),
    dailyTokenLimit: integer('daily_token_limit').notNull(),
    ideaId: text('idea_id').references(() => tasks.id, { onDelete: 'set null' }),
    createdBy: text('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    ideaIdx: index('idx_debug_diagnoses_idea').on(table.ideaId),
    errorCreatedIdx: index('idx_debug_diagnoses_error_created').on(table.errorId, table.createdAt),
    windowIdx: index('idx_debug_diagnoses_window').on(table.startTime, table.endTime),
  })
);
export const debugDiagnosisRuns = sqliteTable(
  'debug_diagnosis_runs',
  {
    id: text('id').primaryKey(),
    legacyStatus: text('status', { enum: ['queued', 'running', 'succeeded', 'failed'] }).notNull(),
    status: text('run_status', {
      enum: ['queued', 'running', 'succeeded', 'failed', 'cancelled'],
    }).notNull(),
    errorId: text('error_id'),
    startTime: text('start_time').notNull(),
    endTime: text('end_time').notNull(),
    diagnosisId: text('diagnosis_id').references(() => debugDiagnoses.id, { onDelete: 'set null' }),
    retryOfRunId: text('retry_of_run_id'),
    currentStep: text('current_step'),
    heartbeatAt: text('heartbeat_at'),
    attempt: integer('attempt').notNull().default(0),
    executorVersion: text('executor_version').notNull().default('diagnosis-runner-v1'),
    cancelRequestedAt: text('cancel_requested_at'),
    deadlineAt: text('deadline_at').notNull(),
    model: text('model'),
    turns: integer('turns').notNull().default(0),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    dailyTokensUsed: integer('daily_tokens_used').notNull().default(0),
    dailyTokenLimit: integer('daily_token_limit').notNull().default(0),
    errorMessage: text('error_message'),
    createdBy: text('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    startedAt: text('started_at'),
    completedAt: text('completed_at'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    statusCreatedIdx: index('idx_debug_diagnosis_runs_canonical_status_created').on(
      table.status,
      table.createdAt
    ),
    activeDeadlineIdx: index('idx_debug_diagnosis_runs_canonical_active_deadline').on(
      table.status,
      table.deadlineAt
    ),
    errorCreatedIdx: index('idx_debug_diagnosis_runs_error_created').on(
      table.errorId,
      table.createdAt
    ),
    windowIdx: index('idx_debug_diagnosis_runs_window').on(table.startTime, table.endTime),
  })
);

/**
 * Index of full, redacted debugging-agent run traces stored in R2 (migration 0272). One row per
 * run of either driver (inline triage or the DiagnosisRunner DO), including failed runs that never
 * produced a diagnosis. Purged by the daily operations-telemetry retention sweep.
 */
export const debugAgentTraces = sqliteTable(
  'debug_agent_traces',
  {
    id: text('id').primaryKey(),
    r2Key: text('r2_key').notNull(),
    schemaVersion: integer('schema_version').notNull(),
    driver: text('driver', { enum: ['inline', 'diagnosis-runner'] }).notNull(),
    featureKey: text('feature_key').notNull(),
    model: text('model').notNull(),
    outcome: text('outcome', { enum: ['succeeded', 'failed', 'cancelled'] }).notNull(),
    failureCode: text('failure_code'),
    runId: text('run_id'),
    diagnosisId: text('diagnosis_id'),
    errorId: text('error_id'),
    turns: integer('turns').notNull().default(0),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    sizeBytes: integer('size_bytes').notNull().default(0),
    createdAt: text('created_at').notNull(),
  },
  (table) => ({
    createdIdx: index('idx_debug_agent_traces_created').on(table.createdAt, table.id),
    runIdx: index('idx_debug_agent_traces_run').on(table.runId),
    diagnosisIdx: index('idx_debug_agent_traces_diagnosis').on(table.diagnosisId),
  })
);

export const debugDiagnosisRunEvents = sqliteTable(
  'debug_diagnosis_run_events',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => debugDiagnosisRuns.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull(),
    stepKey: text('step_key').notNull(),
    eventType: text('event_type').notNull(),
    status: text('status').notNull(),
    sourceName: text('source_name'),
    argumentsPreview: text('arguments_preview'),
    evidencePreview: text('evidence_preview'),
    resultCount: integer('result_count'),
    durationMs: integer('duration_ms'),
    retryAttempt: integer('retry_attempt').notNull().default(0),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    runSequenceIdx: index('idx_debug_diagnosis_events_run_sequence').on(
      table.runId,
      table.sequence
    ),
    runStepUnique: uniqueIndex('idx_debug_diagnosis_events_run_step').on(
      table.runId,
      table.stepKey
    ),
  })
);

export const platformFeedbackTriages = sqliteTable(
  'platform_feedback_triages',
  {
    signature: text('signature').primaryKey(),
    canonicalSignature: text('canonical_signature'),
    source: text('source').notNull(),
    summary: text('summary').notNull(),
    firstSeenAt: integer('first_seen_at').notNull(),
    lastSeenAt: integer('last_seen_at').notNull(),
    occurrenceCount: integer('occurrence_count').notNull(),
    severity: text('severity').notNull().default('error'),
    evidenceRefs: text('evidence_refs').notNull(),
    diagnosisId: text('diagnosis_id').references(() => debugDiagnoses.id, { onDelete: 'set null' }),
    ideaId: text('idea_id').references(() => tasks.id, { onDelete: 'set null' }),
    /** `tasks.updated_at` the pipeline last wrote to `idea_id`, `'released'`, or NULL (legacy). */
    ideaOwnedAt: text('idea_owned_at'),
    claimToken: text('claim_token'),
    claimExpiresAt: integer('claim_expires_at'),
    failureCount: integer('failure_count').notNull().default(0),
    lastFailureReason: text('last_failure_reason'),
    lastFailedAt: integer('last_failed_at'),
    rejectedAt: integer('rejected_at'),
    budgetDeferredUntil: integer('budget_deferred_until'),
    budgetDeferredReason: text('budget_deferred_reason'),
    budgetDeferCount: integer('budget_defer_count').notNull().default(0),
    lastBudgetDeferredAt: integer('last_budget_deferred_at'),
    queueState: text('queue_state').notNull().default('resolved'),
    queuedAt: integer('queued_at'),
    dispatchLeaseToken: text('dispatch_lease_token'),
    dispatchLeaseExpiresAt: integer('dispatch_lease_expires_at'),
    dispatchedTriggerId: text('dispatched_trigger_id').references(() => triggers.id, {
      onDelete: 'set null',
    }),
    dispatchedExecutionId: text('dispatched_execution_id').references(() => triggerExecutions.id, {
      onDelete: 'set null',
    }),
    dispatchedTaskId: text('dispatched_task_id').references(() => tasks.id, {
      onDelete: 'set null',
    }),
    dispatchedAt: integer('dispatched_at'),
    dispatchAttempts: integer('dispatch_attempts').notNull().default(0),
    incidentClaimToken: text('incident_claim_token'),
    incidentClaimExpiresAt: integer('incident_claim_expires_at'),
    incidentClaimedByTaskId: text('incident_claimed_by_task_id').references(() => tasks.id, {
      onDelete: 'set null',
    }),
    incidentClaimedAt: integer('incident_claimed_at'),
    resolvedAt: integer('resolved_at'),
    resolvedByTaskId: text('resolved_by_task_id').references(() => tasks.id, {
      onDelete: 'set null',
    }),
    resolutionNote: text('resolution_note'),
    resolutionReferences: text('resolution_references'),
    expiredAt: integer('expired_at'),
    /** Watching disposition (migration 0264): the latest watch decision, epoch ms. */
    watchingSince: integer('watching_since'),
    watchReason: text('watch_reason'),
    /** JSON object of epoch hour -> occurrences recorded while watching. */
    watchHourlyCounts: text('watch_hourly_counts'),
    watchEscalatedAt: integer('watch_escalated_at'),
    watchEscalationReason: text('watch_escalation_reason'),
    /** Migration 0265: last_seen_at when watching began, and ids counted since (JSON). */
    watchCountFloor: integer('watch_count_floor'),
    watchCountedIds: text('watch_counted_ids'),
    /** Migration 0266: occurrences already in the watch decision's hour bucket. */
    watchSpikeOffset: integer('watch_spike_offset'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => ({
    deleteDispatchedTriggerIdIdx: index(
      'idx_delete_platform_feedback_triages_dispatched_trigger_id'
    ).on(table.dispatchedTriggerId),
    deleteDispatchedExecutionIdIdx: index(
      'idx_delete_platform_feedback_triages_dispatched_execution_id'
    ).on(table.dispatchedExecutionId),
    dispatchedTaskIdx: index('idx_platform_feedback_triages_dispatched_task').on(
      table.dispatchedTaskId
    ),
    claimedTaskIdx: index('idx_platform_feedback_triages_claimed_task').on(
      table.incidentClaimedByTaskId
    ),
    resolvedTaskIdx: index('idx_platform_feedback_triages_resolved_task').on(
      table.resolvedByTaskId
    ),
    ideaIdx: index('idx_platform_feedback_triages_idea').on(table.ideaId),
    canonicalSignatureIdx: uniqueIndex('idx_platform_feedback_triages_canonical_signature')
      .on(table.canonicalSignature)
      .where(sql`${table.canonicalSignature} IS NOT NULL`),
    lastSeenIdx: index('idx_platform_feedback_triages_last_seen').on(table.lastSeenAt),
    rejectedIdx: index('idx_platform_feedback_triages_rejected').on(table.rejectedAt),
    queueStateIdx: index('idx_platform_feedback_triages_queue_state').on(
      table.queueState,
      table.queuedAt,
      table.lastSeenAt
    ),
    dispatchLeaseIdx: index('idx_platform_feedback_triages_dispatch_lease').on(
      table.dispatchLeaseExpiresAt
    ),
    incidentClaimIdx: index('idx_platform_feedback_triages_incident_claim').on(
      table.incidentClaimExpiresAt
    ),
    budgetDeferIdx: index('idx_platform_feedback_triages_budget_defer')
      .on(table.budgetDeferredUntil)
      .where(sql`${table.budgetDeferredUntil} IS NOT NULL`),
  })
);

// =============================================================================
// DEPLOYMENT ENVIRONMENTS
// =============================================================================

export const deploymentEnvironments = sqliteTable(
  'deployment_environments',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    status: text('status').notNull().default('active'),
    /** Deployment node hosting this environment; many environments may share one node. */
    nodeId: text('node_id').references(() => nodes.id, { onDelete: 'set null' }),
    /** True when the latest submitted manifest declares persistent volumes. */
    requiresVolumes: integer('requires_volumes', { mode: 'boolean' }).notNull().default(false),
    /** Exact aggregate manifest reservation consumed by deployment-node admission. */
    resolvedReservationJson: text('resolved_reservation_json'),
    /** Cloud provider used for placement (e.g. 'hetzner', 'scaleway'). */
    provider: text('provider'),
    /** Provider location/region for placement constraint. */
    location: text('location'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    createdByUserId: text('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdByAgentProfileId: text('created_by_agent_profile_id').references(
      () => agentProfiles.id,
      {
        onDelete: 'set null',
      }
    ),
    createdByTaskId: text('created_by_task_id').references(() => tasks.id, {
      onDelete: 'set null',
    }),
    createdByWorkspaceId: text('created_by_workspace_id'),
    creationSource: text('creation_source').notNull().default('user'),
    secretsUpdatedAt: text('secrets_updated_at'),
    configUpdatedAt: text('config_updated_at'),
    /** Latest deployment state observed from the authenticated deployment node. */
    observedAppliedSeq: integer('observed_applied_seq'),
    observedStatus: text('observed_status'),
    observedErrorMessage: text('observed_error_message'),
    observedServicesJson: text('observed_services_json'),
    observedDeployStatusJson: text('observed_deploy_status_json'),
    observedDiskTelemetryJson: text('observed_disk_telemetry_json'),
    /** Desired and observed route-only Caddy configuration revision. */
    desiredRoutingRevision: integer('desired_routing_revision').notNull().default(0),
    observedRoutingRevision: integer('observed_routing_revision').notNull().default(0),
    observedRoutingStatus: text('observed_routing_status'),
    observedRoutingError: text('observed_routing_error'),
    observedRoutingAt: text('observed_routing_at'),
    observedAt: text('observed_at'),
    /** User-controlled gate for agent-facing app-deployment tools. */
    agentDeployEnabled: integer('agent_deploy_enabled', { mode: 'boolean' })
      .notNull()
      .default(false),
    offboardingStatus: text('offboarding_status'),
    agentDeployEnabledBy: text('agent_deploy_enabled_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    agentDeployEnabledAt: text('agent_deploy_enabled_at'),
    agentDeployDisabledAt: text('agent_deploy_disabled_at'),
    allowedDeployProfileIdsJson: text('allowed_deploy_profile_ids_json'),
  },
  (table) => ({
    projectNameUnique: uniqueIndex('idx_deployment_environments_project_name').on(
      table.projectId,
      table.name
    ),
    createdByTaskIdx: index('idx_deployment_environments_created_by_task').on(
      table.createdByTaskId
    ),
    projectIdIdx: index('idx_deployment_environments_project_id').on(table.projectId),
    nodeIdIdx: index('idx_deployment_environments_node_id').on(table.nodeId),
    observedStatusIdx: index('idx_deployment_environments_observed_status').on(
      table.observedStatus
    ),
    routingRevisionIdx: index('idx_deployment_environments_routing_revision').on(
      table.desiredRoutingRevision,
      table.observedRoutingRevision
    ),
    agentDeployEnabledIdx: index('idx_deployment_environments_agent_deploy_enabled').on(
      table.agentDeployEnabled
    ),
    createdByAgentProfileIdx: index('idx_deployment_environments_created_by_agent_profile').on(
      table.createdByAgentProfileId
    ),
    creationSourceIdx: index('idx_deployment_environments_creation_source').on(
      table.creationSource
    ),
  })
);

export type DeploymentEnvironmentRow = typeof deploymentEnvironments.$inferSelect;
export type NewDeploymentEnvironmentRow = typeof deploymentEnvironments.$inferInsert;

// =============================================================================
// DEPLOYMENT SECRETS
// =============================================================================

export const deploymentSecrets = sqliteTable(
  'deployment_secrets',
  {
    id: text('id').primaryKey(),
    environmentId: text('environment_id')
      .notNull()
      .references(() => deploymentEnvironments.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    encryptedValue: text('encrypted_value').notNull(),
    iv: text('iv').notNull(),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    envNameUnique: uniqueIndex('idx_deployment_secrets_env_name').on(
      table.environmentId,
      table.name
    ),
    environmentIdIdx: index('idx_deployment_secrets_environment_id').on(table.environmentId),
  })
);

export type DeploymentSecretRow = typeof deploymentSecrets.$inferSelect;
export type NewDeploymentSecretRow = typeof deploymentSecrets.$inferInsert;

// =============================================================================
// DEPLOYMENT ENVIRONMENT CONFIG VARS
// =============================================================================

/** Per-deployment-environment Compose interpolation variables.
 *  Secret values are AES-256-GCM encrypted; non-secret values are stored in plaintext. */
export const deploymentEnvironmentConfigVars = sqliteTable(
  'deployment_environment_config_vars',
  {
    id: text('id').primaryKey(),
    environmentId: text('environment_id')
      .notNull()
      .references(() => deploymentEnvironments.id, { onDelete: 'cascade' }),
    envKey: text('env_key').notNull(),
    /** When isSecret=true: AES-256-GCM ciphertext (base64). When isSecret=false: plaintext value. */
    storedValue: text('stored_value').notNull(),
    /** AES-256-GCM IV (base64). Null when isSecret=false (value stored in plaintext). */
    valueIv: text('value_iv'),
    isSecret: integer('is_secret', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    envKeyUnique: uniqueIndex('idx_deployment_environment_config_vars_env_key').on(
      table.environmentId,
      table.envKey
    ),
    environmentIdIdx: index('idx_deployment_environment_config_vars_environment_id').on(
      table.environmentId
    ),
  })
);

export type DeploymentEnvironmentConfigVarRow = typeof deploymentEnvironmentConfigVars.$inferSelect;
export type NewDeploymentEnvironmentConfigVarRow =
  typeof deploymentEnvironmentConfigVars.$inferInsert;

// =============================================================================
// DEPLOYMENT RELEASES
// =============================================================================

export const deploymentReleases = sqliteTable(
  'deployment_releases',
  {
    id: text('id').primaryKey(),
    environmentId: text('environment_id')
      .notNull()
      .references(() => deploymentEnvironments.id, { onDelete: 'cascade' }),
    manifest: text('manifest').notNull(),
    version: integer('version').notNull(),
    status: text('status').notNull().default('created'),
    /** Updated whenever the control plane changes release.status. Added in migration 0112. */
    statusUpdatedAt: text('status_updated_at'),
    // Discriminator for how the release was produced (migration 0073).
    // NULL / 'build-on-node' = manifest is a DeploymentManifest.
    // 'compose-publish' = manifest is a captured `docker compose publish`
    //   ReleaseSubmission (compose YAML + image-digests + pushed service refs).
    source: text('source'),
    createdBy: text('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    environmentIdIdx: index('idx_deployment_releases_environment_id').on(table.environmentId),
    envVersionUnique: uniqueIndex('idx_deployment_releases_env_version').on(
      table.environmentId,
      table.version
    ),
    sourceIdx: index('idx_deployment_releases_source').on(table.source),
    statusUpdatedAtIdx: index('idx_deployment_releases_status_updated_at').on(
      table.status,
      table.statusUpdatedAt
    ),
  })
);

export type DeploymentReleaseRow = typeof deploymentReleases.$inferSelect;
export type NewDeploymentReleaseRow = typeof deploymentReleases.$inferInsert;

// =============================================================================
// DEPLOYMENT PUBLISH JOBS
// =============================================================================

export const deploymentPublishJobs = sqliteTable(
  'deployment_publish_jobs',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    environmentId: text('environment_id')
      .notNull()
      .references(() => deploymentEnvironments.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    nodeId: text('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    taskId: text('task_id'),
    agentProfileId: text('agent_profile_id'),
    requestedBy: text('requested_by')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    environmentName: text('environment_name').notNull(),
    reference: text('reference').notNull().default('latest'),
    workingDir: text('working_dir'),
    sourceDir: text('source_dir'),
    status: text('status').notNull().default('queued'),
    currentStep: text('current_step'),
    releaseId: text('release_id').references(() => deploymentReleases.id, {
      onDelete: 'set null',
    }),
    releaseVersion: integer('release_version'),
    releaseStatus: text('release_status'),
    errorMessage: text('error_message'),
    errorCode: text('error_code'),
    retryable: integer('retryable', { mode: 'boolean' }).notNull().default(false),
    executor: text('executor').notNull().default('node'),
    executorInstanceId: text('executor_instance_id'),
    executorDeadlineAt: text('executor_deadline_at'),
    executorNotBefore: text('executor_not_before'),
    contextShadow: integer('context_shadow', { mode: 'boolean' }).notNull().default(false),
    contextR2Key: text('context_r2_key'),
    contextBytes: integer('context_bytes'),
    contextSha256: text('context_sha256'),
    contextProjectName: text('context_project_name'),
    queuedAt: text('queued_at'),
    attempt: integer('attempt').notNull().default(1),
    lastEventAt: text('last_event_at'),
    // Null means a legacy executor: only the overall deadline may expire it.
    lastHeartbeatAt: text('last_heartbeat_at'),
    startedAt: text('started_at'),
    completedAt: text('completed_at'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    projectCreatedAtIdx: index('idx_deployment_publish_jobs_project_created_at').on(
      table.projectId,
      table.createdAt
    ),
    environmentCreatedAtIdx: index('idx_deployment_publish_jobs_environment_created_at').on(
      table.environmentId,
      table.createdAt
    ),
    workspaceCreatedAtIdx: index('idx_deployment_publish_jobs_workspace_created_at').on(
      table.workspaceId,
      table.createdAt
    ),
    statusUpdatedAtIdx: index('idx_deployment_publish_jobs_status_updated_at').on(
      table.status,
      table.updatedAt
    ),
    releaseIdIdx: index('idx_deployment_publish_jobs_release_id').on(table.releaseId),
  })
);

export type DeploymentPublishJobRow = typeof deploymentPublishJobs.$inferSelect;
export type NewDeploymentPublishJobRow = typeof deploymentPublishJobs.$inferInsert;

export const deploymentPublishJobEvents = sqliteTable(
  'deployment_publish_job_events',
  {
    id: text('id').primaryKey(),
    publishJobId: text('publish_job_id')
      .notNull()
      .references(() => deploymentPublishJobs.id, { onDelete: 'cascade' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    environmentId: text('environment_id')
      .notNull()
      .references(() => deploymentEnvironments.id, { onDelete: 'cascade' }),
    nodeId: text('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    /** Immutable node identifier for event history when node FK semantics change. */
    nodeIdentifier: text('node_identifier'),
    workspaceId: text('workspace_id').notNull(),
    seq: integer('seq').notNull(),
    level: text('level').notNull().default('info'),
    eventType: text('event_type').notNull(),
    step: text('step'),
    message: text('message').notNull(),
    detailJson: text('detail_json'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    jobSeqUnique: uniqueIndex('idx_deployment_publish_job_events_job_seq').on(
      table.publishJobId,
      table.seq
    ),
    projectCreatedAtIdx: index('idx_deployment_publish_job_events_project_created_at').on(
      table.projectId,
      table.createdAt
    ),
    environmentCreatedAtIdx: index('idx_deployment_publish_job_events_environment_created_at').on(
      table.environmentId,
      table.createdAt
    ),
  })
);

export type DeploymentPublishJobEventRow = typeof deploymentPublishJobEvents.$inferSelect;
export type NewDeploymentPublishJobEventRow = typeof deploymentPublishJobEvents.$inferInsert;

export const deploymentReleaseEvents = sqliteTable(
  'deployment_release_events',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    environmentId: text('environment_id')
      .notNull()
      .references(() => deploymentEnvironments.id, { onDelete: 'cascade' }),
    releaseId: text('release_id').references(() => deploymentReleases.id, {
      onDelete: 'cascade',
    }),
    releaseVersion: integer('release_version'),
    nodeId: text('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    /** Immutable node identifier for event history when node FK semantics change. */
    nodeIdentifier: text('node_identifier'),
    seq: integer('seq').notNull(),
    level: text('level').notNull().default('info'),
    eventType: text('event_type').notNull(),
    step: text('step'),
    message: text('message').notNull(),
    detailJson: text('detail_json'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    deleteProjectIdIdx: index('idx_delete_deployment_release_events_project_id').on(
      table.projectId
    ),
    releaseSeqIdx: index('idx_deployment_release_events_release_seq').on(
      table.releaseId,
      table.seq
    ),
    environmentCreatedAtIdx: index('idx_deployment_release_events_environment_created_at').on(
      table.environmentId,
      table.createdAt
    ),
    nodeCreatedAtIdx: index('idx_deployment_release_events_node_created_at').on(
      table.nodeId,
      table.createdAt
    ),
  })
);

export type DeploymentReleaseEventRow = typeof deploymentReleaseEvents.$inferSelect;
export type NewDeploymentReleaseEventRow = typeof deploymentReleaseEvents.$inferInsert;

// =============================================================================
// DEPLOYMENT VOLUMES
// =============================================================================

export const deploymentVolumes = sqliteTable(
  'deployment_volumes',
  {
    id: text('id').primaryKey(),
    environmentId: text('environment_id')
      .notNull()
      .references(() => deploymentEnvironments.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    providerVolumeId: text('provider_volume_id').notNull(),
    providerName: text('provider_name').notNull(),
    sizeGb: integer('size_gb').notNull(),
    location: text('location').notNull(),
    status: text('status').notNull().default('available'),
    attachedServerId: text('attached_server_id'),
    linuxDevice: text('linux_device'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    envNameUnique: uniqueIndex('idx_deployment_volumes_env_name').on(
      table.environmentId,
      table.name
    ),
    environmentIdIdx: index('idx_deployment_volumes_environment_id').on(table.environmentId),
  })
);

export type DeploymentVolumeRow = typeof deploymentVolumes.$inferSelect;
export type NewDeploymentVolumeRow = typeof deploymentVolumes.$inferInsert;

// =============================================================================
// DEPLOYMENT CUSTOM DOMAINS (migration 0076)
// =============================================================================
// A user-owned subdomain attached to an existing public route of an
// environment. SAM verifies the hostname resolves to the route target via
// Cloudflare DoH, then emits an additional Caddy site block (same hostPort as
// the parent public route) in the signed ApplyPayload. SAM does NOT create the
// user's DNS record.

export const deploymentCustomDomains = sqliteTable(
  'deployment_custom_domains',
  {
    id: text('id').primaryKey(),
    environmentId: text('environment_id')
      .notNull()
      .references(() => deploymentEnvironments.id, { onDelete: 'cascade' }),
    /** Service name of the parent public route this domain attaches to. */
    service: text('service').notNull(),
    /** Container port of the parent public route. */
    port: integer('port').notNull(),
    /** Zero-based route index of the parent public route within the manifest. */
    routeIndex: integer('route_index').notNull(),
    /** The user's custom hostname (e.g. app.theircompany.com). */
    hostname: text('hostname').notNull(),
    /** 'pending' | 'verified' | 'failed'. */
    verificationStatus: text('verification_status').notNull().default('pending'),
    /** Human-readable reason the last verification attempt failed. */
    verificationError: text('verification_error'),
    verifiedAt: text('verified_at'),
    /** SAM-owned generated hostname this domain resolved to when verified. */
    verifiedCnameTarget: text('verified_cname_target'),
    /** 'active' | 'deactivating' | 'deleted'. */
    desiredState: text('desired_state').notNull().default('active'),
    /** Route-application lifecycle status exposed separately from DNS status. */
    routingStatus: text('routing_status').notNull().default('pending_dns'),
    activationRoutingRevision: integer('activation_routing_revision'),
    deactivationRoutingRevision: integer('deactivation_routing_revision'),
    deletedAt: text('deleted_at'),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    hostnameUnique: uniqueIndex('idx_deployment_custom_domains_hostname').on(table.hostname),
    environmentIdIdx: index('idx_deployment_custom_domains_environment_id').on(table.environmentId),
    environmentStateIdx: index('idx_deployment_custom_domains_environment_state').on(
      table.environmentId,
      table.desiredState,
      table.routingStatus
    ),
    activationRevisionIdx: index('idx_deployment_custom_domains_activation_revision').on(
      table.environmentId,
      table.activationRoutingRevision
    ),
    deactivationRevisionIdx: index('idx_deployment_custom_domains_deactivation_revision').on(
      table.environmentId,
      table.deactivationRoutingRevision
    ),
  })
);

export type DeploymentCustomDomainRow = typeof deploymentCustomDomains.$inferSelect;
export type NewDeploymentCustomDomainRow = typeof deploymentCustomDomains.$inferInsert;

export const deploymentCustomDomainEvents = sqliteTable(
  'deployment_custom_domain_events',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    environmentId: text('environment_id')
      .notNull()
      .references(() => deploymentEnvironments.id, { onDelete: 'cascade' }),
    customDomainId: text('custom_domain_id').references(() => deploymentCustomDomains.id, {
      onDelete: 'set null',
    }),
    hostname: text('hostname').notNull(),
    nodeId: text('node_id').references(() => nodes.id, { onDelete: 'set null' }),
    nodeIdentifier: text('node_identifier'),
    routingRevision: integer('routing_revision'),
    eventType: text('event_type').notNull(),
    level: text('level').notNull().default('info'),
    message: text('message').notNull(),
    detailJson: text('detail_json'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    deleteProjectIdIdx: index('idx_delete_deployment_custom_domain_events_project_id').on(
      table.projectId
    ),
    environmentCreatedAtIdx: index('idx_deployment_custom_domain_events_environment_created_at').on(
      table.environmentId,
      table.createdAt
    ),
    domainCreatedAtIdx: index('idx_deployment_custom_domain_events_domain_created_at').on(
      table.customDomainId,
      table.createdAt
    ),
    nodeCreatedAtIdx: index('idx_deployment_custom_domain_events_node_created_at').on(
      table.nodeIdentifier,
      table.createdAt
    ),
  })
);

export type DeploymentCustomDomainEventRow = typeof deploymentCustomDomainEvents.$inferSelect;
export type NewDeploymentCustomDomainEventRow = typeof deploymentCustomDomainEvents.$inferInsert;

// =============================================================================
// Composable Credentials — three-primitive model (migration 0071)
// =============================================================================

export const ccCredentials = sqliteTable(
  'cc_credentials',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    kind: text('kind').notNull(), // 'api-key' | 'oauth-token' | 'openai-compatible' | 'cloud-provider' | 'auth-json'
    encryptedToken: text('encrypted_token').notNull(),
    iv: text('iv').notNull(),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    ownerIdx: index('idx_cc_credentials_owner').on(table.ownerId),
    ownerKindIdx: index('idx_cc_credentials_owner_kind').on(table.ownerId, table.kind),
    // GCP workload identity pool ownership probe (migration 0262).
    cloudCredential: index('idx_cc_credentials_cloud')
      .on(table.id)
      .where(sql`kind = 'cloud-provider'`),
  })
);

export type CCCredentialRow = typeof ccCredentials.$inferSelect;
export type NewCCCredentialRow = typeof ccCredentials.$inferInsert;

export const ccConfigurations = sqliteTable(
  'cc_configurations',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    consumerKind: text('consumer_kind').notNull(), // 'agent' | 'compute'
    consumerTarget: text('consumer_target').notNull(), // 'claude-code' | 'hetzner' etc.
    credentialId: text('credential_id').references(() => ccCredentials.id, {
      onDelete: 'set null',
    }),
    settingsJson: text('settings_json'), // JSON blob
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    ownerIdx: index('idx_cc_configurations_owner').on(table.ownerId),
    credentialIdx: index('idx_cc_configurations_credential').on(table.credentialId),
  })
);

export type CCConfigurationRow = typeof ccConfigurations.$inferSelect;
export type NewCCConfigurationRow = typeof ccConfigurations.$inferInsert;

export const ccAttachments = sqliteTable(
  'cc_attachments',
  {
    id: text('id').primaryKey(),
    configurationId: text('configuration_id')
      .notNull()
      .references(() => ccConfigurations.id, { onDelete: 'cascade' }),
    consumerKind: text('consumer_kind').notNull(),
    consumerTarget: text('consumer_target').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    userIdx: index('idx_cc_attachments_user').on(table.userId),
    userConsumerIdx: index('idx_cc_attachments_user_consumer').on(
      table.userId,
      table.consumerKind,
      table.consumerTarget
    ),
    projectIdx: index('idx_cc_attachments_project').on(
      table.userId,
      table.projectId,
      table.consumerKind,
      table.consumerTarget
    ),
    configIdx: index('idx_cc_attachments_config').on(table.configurationId),
  })
);

export type CCAttachmentRow = typeof ccAttachments.$inferSelect;
export type NewCCAttachmentRow = typeof ccAttachments.$inferInsert;

/**
 * Personal profile pins (migration 0215): one user's account choice for one agent
 * profile. Kept out of cc_attachments, whose readers treat a NULL project as the
 * user's default.
 */
export const ccProfileAttachments = sqliteTable(
  'cc_profile_attachments',
  {
    id: text('id').primaryKey(),
    configurationId: text('configuration_id')
      .notNull()
      .references(() => ccConfigurations.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    agentProfileId: text('agent_profile_id')
      .notNull()
      .references(() => agentProfiles.id, { onDelete: 'cascade' }),
    consumerKind: text('consumer_kind').notNull(),
    consumerTarget: text('consumer_target').notNull(),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => ({
    userProfileConsumerIdx: uniqueIndex('idx_cc_profile_attachments_user_profile_consumer').on(
      table.userId,
      table.agentProfileId,
      table.consumerKind,
      table.consumerTarget
    ),
    profileIdx: index('idx_cc_profile_attachments_profile').on(table.agentProfileId),
    configIdx: index('idx_cc_profile_attachments_config').on(table.configurationId),
  })
);

export type CCProfileAttachmentRow = typeof ccProfileAttachments.$inferSelect;

/**
 * Operations debugger tool audit trail (migration 0217). No foreign keys: a row must
 * outlive the actor, task and target it records. Purged by `purgeExpiredOperationsAudit`.
 */
export const operationsAuditLog = sqliteTable(
  'operations_audit_log',
  {
    id: text('id').primaryKey(),
    actorUserId: text('actor_user_id').notNull(),
    taskId: text('task_id').notNull(),
    tool: text('tool').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id'),
    outcome: text('outcome').notNull(),
    detail: text('detail'),
    approvalId: text('approval_id'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`),
  },
  (table) => ({
    createdAtIdx: index('idx_operations_audit_log_created_at').on(table.createdAt),
    taskIdx: index('idx_operations_audit_log_task').on(table.taskId, table.createdAt),
  })
);

export type OperationsAuditLogRow = typeof operationsAuditLog.$inferSelect;

// =============================================================================
// Lifecycle latency monitoring (migration 0220)
// =============================================================================
// Written only by services/lifecycle-latency/watchdog.ts, which samples transient states.
export const lifecycleStateObservations = sqliteTable(
  'lifecycle_state_observations',
  {
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    status: text('status').notNull(),
    firstSeenAt: text('first_seen_at').notNull(),
    lastSeenAt: text('last_seen_at').notNull(),
    alertedAt: text('alerted_at'),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.entityType, table.entityId, table.status] }),
    seenIdx: index('idx_lifecycle_state_observations_seen').on(
      table.entityType,
      table.status,
      table.firstSeenAt
    ),
  })
);

export const lifecycleStateEpisodes = sqliteTable(
  'lifecycle_state_episodes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    status: text('status').notNull(),
    firstSeenAt: text('first_seen_at').notNull(),
    lastSeenAt: text('last_seen_at').notNull(),
    endedAt: text('ended_at').notNull(),
  },
  (table) => ({
    stateEndedIdx: index('idx_lifecycle_state_episodes_state_ended').on(
      table.entityType,
      table.status,
      table.endedAt
    ),
    endedIdx: index('idx_lifecycle_state_episodes_ended').on(table.endedAt),
  })
);

/**
 * One row per reported lifecycle phase (Insights slice T, migrations 0250 and 0260). Written by
 * `recordLifecycleTimings` and `recordRunnerPhase`, read by `packages/operations`
 * `insights-phase-timings`, purged by the daily lifecycle latency evaluation. No foreign keys:
 * bounded telemetry must never block or cascade an entity delete. `createdAt` is epoch ms.
 */
export const lifecyclePhaseTimings = sqliteTable(
  'lifecycle_phase_timings',
  {
    id: integer('id').primaryKey(),
    operation: text('operation').notNull(),
    phase: text('phase').notNull(),
    outcome: text('outcome').notNull(),
    durationMs: integer('duration_ms').notNull(),
    projectId: text('project_id'),
    workspaceId: text('workspace_id'),
    nodeId: text('node_id'),
    chatSessionId: text('chat_session_id'),
    taskId: text('task_id'),
    skillId: text('skill_id'),
    agentProfileId: text('agent_profile_id'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => ({
    workspaceIdx: index('idx_lifecycle_phase_timings_workspace')
      .on(table.workspaceId, table.createdAt)
      .where(sql`workspace_id IS NOT NULL`),
    taskIdx: index('idx_lifecycle_phase_timings_task')
      .on(table.taskId, table.createdAt)
      .where(sql`task_id IS NOT NULL`),
    // Migration 0260: per (operation, phase) samples of successful rows, one index range each.
    skillPairIdx: index('idx_lifecycle_phase_timings_skill_pair')
      .on(
        table.projectId,
        table.skillId,
        table.operation,
        table.phase,
        table.outcome,
        table.createdAt
      )
      .where(sql`skill_id IS NOT NULL`),
    profilePairIdx: index('idx_lifecycle_phase_timings_profile_pair')
      .on(
        table.projectId,
        table.agentProfileId,
        table.operation,
        table.phase,
        table.outcome,
        table.createdAt
      )
      .where(sql`agent_profile_id IS NOT NULL`),
    createdIdx: index('idx_lifecycle_phase_timings_created').on(table.createdAt),
  })
);

/**
 * Insights slice U: measured token usage per run (chat session) x model x credential key.
 * Migration 0253. Writers: `apps/api/src/services/agent-run-usage.ts`. Reads:
 * `packages/operations/src/insights-run-usage.ts`. Counters are cumulative; see the migration.
 */
export const agentRunUsage = sqliteTable(
  'agent_run_usage',
  {
    id: integer('id').primaryKey(),
    projectId: text('project_id').notNull(),
    chatSessionId: text('chat_session_id').notNull(),
    workspaceId: text('workspace_id'),
    agentSessionId: text('agent_session_id'),
    source: text('source').notNull(),
    usageEpoch: text('usage_epoch').notNull(),
    model: text('model').notNull().default(''),
    credentialKey: text('credential_key').notNull().default(''),
    credentialSource: text('credential_source'),
    agentType: text('agent_type'),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
    cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
    reasoningTokens: integer('reasoning_tokens'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    keyIdx: uniqueIndex('idx_agent_run_usage_key').on(
      table.projectId,
      table.chatSessionId,
      table.source,
      table.usageEpoch,
      table.model,
      table.credentialKey
    ),
    projectUpdatedIdx: index('idx_agent_run_usage_project_updated').on(
      table.projectId,
      table.updatedAt
    ),
  })
);

/** Sticky disclosure of harness usage refused by admission (migration 0261). */
export const agentRunUsageAdmissionHits = sqliteTable(
  'agent_run_usage_admission_hits',
  {
    projectId: text('project_id').notNull(),
    chatSessionId: text('chat_session_id').notNull(),
    lastRejectedAt: integer('last_rejected_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.projectId, table.chatSessionId] }),
    projectRejectedIdx: index('idx_agent_run_usage_hits_project_rejected').on(
      table.projectId,
      table.lastRejectedAt
    ),
  })
);

/**
 * Daily usage-derived Cloudflare cost estimate, one row per UTC day per product line (Insights
 * slice CF, migration 0256). Written by `runCloudflareCostSnapshot`
 * (apps/api/src/services/cloudflare-cost-snapshot.ts), read by `packages/operations`
 * `insights-installation-cloudflare`. `fetchedAt` is epoch ms; costs are USD estimates.
 */
export const installationCostDaily = sqliteTable(
  'installation_cost_daily',
  {
    source: text('source').notNull(),
    day: text('day').notNull(),
    productLine: text('product_line').notNull(),
    usageQuantity: real('usage_quantity').notNull(),
    usageUnit: text('usage_unit').notNull(),
    estimatedCostUsd: real('estimated_cost_usd').notNull(),
    fetchedAt: integer('fetched_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.source, table.day, table.productLine] }),
  })
);

/** The latest cost snapshot attempt per source (migration 0256), so the card can explain itself. */
export const installationCostSync = sqliteTable('installation_cost_sync', {
  source: text('source').primaryKey(),
  status: text('status').notNull(),
  lastAttemptAt: integer('last_attempt_at').notNull(),
  lastSuccessAt: integer('last_success_at'),
  errorMessage: text('error_message'),
  firstDay: text('first_day'),
  lastDay: text('last_day'),
  rowsWritten: integer('rows_written').notNull().default(0),
});

/**
 * What an inbox item's conversation shows beyond chat messages and comment bodies (0278): the
 * note of each `inbox_write update` and the links attached to each agent response.
 */
export const inboxConversationEntries = sqliteTable(
  'inbox_conversation_entries',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    itemRef: text('item_ref').notNull(),
    kind: text('kind', { enum: INBOX_CONVERSATION_ENTRY_KINDS }).notNull(),
    threadId: text('thread_id'),
    sessionId: text('session_id').notNull(),
    detailJson: text('detail_json').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => ({
    itemIdx: index('idx_inbox_conversation_entries_item').on(
      table.projectId,
      table.itemRef,
      table.kind,
      table.createdAt,
      table.id
    ),
    threadIdx: uniqueIndex('idx_inbox_conversation_entries_thread')
      .on(table.projectId, table.threadId)
      .where(sql`thread_id IS NOT NULL`),
  })
);

/** Inbox visibility ledger; bodies remain canonical ProjectData chat messages (0263). */
export const inboxReplies = sqliteTable(
  'inbox_replies',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    itemRef: text('item_ref').notNull(),
    userId: text('user_id').notNull(),
    messageId: text('message_id').notNull(),
    repliedAt: integer('replied_at').notNull(),
    agentActedAt: integer('agent_acted_at'),
    permissionRejected: integer('permission_rejected').notNull().default(0),
    /** Set on the rejection row when the person archives the declined permission (0280). */
    archivedAt: integer('archived_at'),
    deliveryState: text('delivery_state', { enum: ['pending', 'delivered', 'failed'] })
      .notNull()
      .default('pending'),
  },
  (table) => ({
    messageIdx: uniqueIndex('idx_inbox_replies_message').on(
      table.projectId,
      table.itemRef,
      table.messageId
    ),
    latestIdx: index('idx_inbox_replies_latest').on(table.projectId, table.itemRef, table.id),
    permissionIdx: index('idx_inbox_replies_permissions')
      .on(table.projectId, table.itemRef, table.repliedAt, table.archivedAt)
      .where(sql`permission_rejected = 1`),
  })
);
