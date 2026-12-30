// FILE SIZE EXCEPTION: Append-only migration ledger must preserve one auditable execution order. See .claude/rules/18-file-size-limits.md
/**
 * Durable Object SQLite migration runner and migration definitions.
 *
 * Each project's Durable Object maintains its own SQLite database.
 * Migrations are tracked in a `migrations` table and run lazily
 * in the constructor via `blockConcurrencyWhile()`.
 *
 * See: specs/018-project-first-architecture/research.md (Decision 6)
 */
import { MAILBOX_DEFAULTS } from '@simple-agent-manager/shared';
import { log } from '@simple-agent-manager/worker-core';

import { migrateAnchoredComments } from './anchored-comments-migration';
import { migrateProjectSchedules } from './project-event-schedules-schema';
import { migrateResourceLinks } from './resource-links-migration';
import { parseMigrationName } from './row-schemas';

export interface Migration {
  name: string;
  run: (sql: SqlStorage) => void;
}

type MigrationTableSchema = {
  name: string;
  columns: Readonly<Record<string, string>>;
  constraints?: readonly string[];
};

type MigrationIndexSchema = {
  name: string;
  table: string;
  columns: string;
  where?: string;
};

const MIGRATION_IDENTIFIER_PATTERN = /^[a-z][a-z0-9_]*$/;
const MIGRATION_INDEX_COLUMN_LIST_PATTERN =
  /^[a-z][a-z0-9_]*(?:\s+(?:ASC|DESC))?(?:,\s*[a-z][a-z0-9_]*(?:\s+(?:ASC|DESC))?)*$/;

function createTable(sql: SqlStorage, schema: MigrationTableSchema): void {
  assertMigrationIdentifier(schema.name, 'table name');
  for (const column of Object.keys(schema.columns)) {
    assertMigrationIdentifier(column, `${schema.name} column`);
  }
  const definitions = [
    ...Object.entries(schema.columns).map(([name, definition]) => `${name} ${definition}`),
    ...(schema.constraints ?? []),
  ];
  const statement = `
    CREATE TABLE IF NOT EXISTS ${schema.name} (
      ${definitions.join(',\n      ')}
    )
  `;
  sql.exec(statement);
}

function createIndex(sql: SqlStorage, schema: MigrationIndexSchema): void {
  assertMigrationIdentifier(schema.name, 'index name');
  assertMigrationIdentifier(schema.table, `${schema.name} table`);
  assertMigrationIndexColumnList(schema.columns, `${schema.name} columns`);
  const where = schema.where ? ` WHERE ${schema.where}` : '';
  const statement = `CREATE INDEX IF NOT EXISTS ${schema.name} ON ${schema.table}(${schema.columns})${where}`;
  sql.exec(statement);
}

function assertMigrationIdentifier(value: string, label: string): void {
  if (!MIGRATION_IDENTIFIER_PATTERN.test(value)) {
    throw new Error(`Invalid migration ${label}: ${value}`);
  }
}

function assertMigrationIndexColumnList(value: string, label: string): void {
  if (!MIGRATION_INDEX_COLUMN_LIST_PATTERN.test(value)) {
    throw new Error(`Invalid migration ${label}: ${value}`);
  }
}

const PROJECT_EVENT_TABLE_SCHEMAS: readonly MigrationTableSchema[] = [
  {
    name: 'project_events',
    columns: {
      id: 'TEXT PRIMARY KEY',
      project_id: 'TEXT NOT NULL',
      contract_version: 'INTEGER NOT NULL DEFAULT 1',
      source: 'TEXT NOT NULL',
      event_type: 'TEXT NOT NULL',
      subject_type: 'TEXT NOT NULL',
      subject_id: 'TEXT NOT NULL',
      severity:
        "TEXT NOT NULL CHECK (severity IN ('debug', 'info', 'notice', 'warning', 'error', 'critical'))",
      delivery_key: 'TEXT NOT NULL',
      payload_fingerprint: 'TEXT NOT NULL',
      metadata_json: 'TEXT NOT NULL',
      metadata_bytes: 'INTEGER NOT NULL',
      display_json: 'TEXT NOT NULL',
      display_bytes: 'INTEGER NOT NULL',
      raw_payload_ref_json: 'TEXT',
      raw_payload_ref_bytes: 'INTEGER NOT NULL DEFAULT 0',
      occurred_at: 'INTEGER NOT NULL',
      received_at: 'INTEGER NOT NULL',
      updated_at: 'INTEGER NOT NULL',
      state: "TEXT NOT NULL CHECK (state IN ('recorded', 'conflicted'))",
      duplicate_count: 'INTEGER NOT NULL DEFAULT 0',
      conflict_count: 'INTEGER NOT NULL DEFAULT 0',
      conflict_fingerprint: 'TEXT',
      conflict_detected_at: 'INTEGER',
    },
    constraints: ['UNIQUE(project_id, source, delivery_key)'],
  },
  {
    name: 'project_event_subscriptions',
    columns: {
      id: 'TEXT PRIMARY KEY',
      project_id: 'TEXT NOT NULL',
      contract_version: 'INTEGER NOT NULL DEFAULT 1',
      owner_type:
        "TEXT NOT NULL CHECK (owner_type IN ('human', 'agent', 'system', 'policy', 'standing_watch'))",
      owner_id: 'TEXT NOT NULL',
      owner_name: 'TEXT',
      idempotency_key: 'TEXT NOT NULL',
      idempotency_fingerprint: 'TEXT NOT NULL',
      filter_version: 'INTEGER NOT NULL DEFAULT 1',
      filter_json: 'TEXT NOT NULL',
      filter_fingerprint: 'TEXT NOT NULL',
      match_key_count: 'INTEGER NOT NULL',
      requested_delivery:
        "TEXT NOT NULL CHECK (requested_delivery IN ('record_only', 'existing_session_prompt', 'runtime_steer', 'runtime_interrupt', 'spawn_task'))",
      resolved_delivery:
        "TEXT NOT NULL CHECK (resolved_delivery IN ('record_only', 'recorded_not_injected', 'queued_for_prompt_delivery', 'runtime_steer', 'runtime_interrupt', 'spawn_task', 'unsupported', 'unauthorized'))",
      target_session_id: 'TEXT',
      target_task_id: 'TEXT',
      target_runtime_id: 'TEXT',
      target_agent_id: 'TEXT',
      lifecycle_state:
        "TEXT NOT NULL CHECK (lifecycle_state IN ('active', 'cancelled', 'expired'))",
      reason: 'TEXT',
      created_at: 'INTEGER NOT NULL',
      updated_at: 'INTEGER NOT NULL',
      expires_at: 'INTEGER',
      cancelled_at: 'INTEGER',
      cancelled_by_type:
        "TEXT CHECK (cancelled_by_type IS NULL OR cancelled_by_type IN ('human', 'agent', 'system', 'policy', 'standing_watch'))",
      cancelled_by_id: 'TEXT',
      cancelled_by_name: 'TEXT',
      cancel_reason: 'TEXT',
      last_matched_at: 'INTEGER',
    },
    constraints: ['UNIQUE(project_id, owner_type, owner_id, idempotency_key)'],
  },
  {
    name: 'project_event_subscription_match_keys',
    columns: {
      project_id: 'TEXT NOT NULL',
      subscription_id: 'TEXT NOT NULL REFERENCES project_event_subscriptions(id) ON DELETE CASCADE',
      field_name:
        "TEXT NOT NULL CHECK (field_name IN ('source', 'eventType', 'subjectType', 'subjectId', 'severity'))",
      field_value: 'TEXT NOT NULL',
      match_key: 'TEXT NOT NULL',
      created_at: 'INTEGER NOT NULL',
    },
    constraints: ['PRIMARY KEY (subscription_id, match_key)'],
  },
  {
    name: 'project_event_matches',
    columns: {
      id: 'TEXT PRIMARY KEY',
      project_id: 'TEXT NOT NULL',
      event_id: 'TEXT NOT NULL REFERENCES project_events(id) ON DELETE CASCADE',
      subscription_id: 'TEXT NOT NULL REFERENCES project_event_subscriptions(id) ON DELETE CASCADE',
      state:
        "TEXT NOT NULL CHECK (state IN ('matched', 'batch_created', 'recorded_not_injected', 'expired', 'cancelled'))",
      matched_at: 'INTEGER NOT NULL',
      lifecycle_checked_at: 'INTEGER NOT NULL',
      batch_id: 'TEXT',
      reason: 'TEXT',
    },
    constraints: ['UNIQUE(project_id, event_id, subscription_id)'],
  },
  {
    name: 'project_event_delivery_batches',
    columns: {
      id: 'TEXT PRIMARY KEY',
      project_id: 'TEXT NOT NULL',
      subscription_id: 'TEXT NOT NULL REFERENCES project_event_subscriptions(id) ON DELETE CASCADE',
      idempotency_key: 'TEXT NOT NULL',
      idempotency_fingerprint: 'TEXT NOT NULL',
      state:
        "TEXT NOT NULL CHECK (state IN ('pending', 'recorded_not_injected', 'delivered', 'acked', 'failed', 'ambiguous', 'expired', 'cancelled'))",
      requested_delivery:
        "TEXT NOT NULL CHECK (requested_delivery IN ('record_only', 'existing_session_prompt', 'runtime_steer', 'runtime_interrupt', 'spawn_task'))",
      resolved_delivery:
        "TEXT NOT NULL CHECK (resolved_delivery IN ('record_only', 'recorded_not_injected', 'queued_for_prompt_delivery', 'runtime_steer', 'runtime_interrupt', 'spawn_task', 'unsupported', 'unauthorized'))",
      adapter_decision_json: 'TEXT',
      target_session_id: 'TEXT',
      target_task_id: 'TEXT',
      target_runtime_id: 'TEXT',
      target_agent_id: 'TEXT',
      match_ids_json: 'TEXT NOT NULL',
      event_count: 'INTEGER NOT NULL',
      created_at: 'INTEGER NOT NULL',
      updated_at: 'INTEGER NOT NULL',
      terminal_at: 'INTEGER',
      terminal_reason: 'TEXT',
    },
    constraints: ['UNIQUE(project_id, subscription_id, idempotency_key)'],
  },
  {
    name: 'project_event_delivery_attempts',
    columns: {
      id: 'TEXT PRIMARY KEY',
      project_id: 'TEXT NOT NULL',
      batch_id: 'TEXT NOT NULL REFERENCES project_event_delivery_batches(id) ON DELETE CASCADE',
      idempotency_key: 'TEXT NOT NULL',
      idempotency_fingerprint: 'TEXT NOT NULL',
      attempt_number: 'INTEGER NOT NULL',
      state:
        "TEXT NOT NULL CHECK (state IN ('recorded_not_injected', 'accepted', 'retry', 'failed', 'ambiguous'))",
      adapter: 'TEXT',
      protocol_version: 'TEXT',
      runtime_id: 'TEXT',
      receipt_id: 'TEXT',
      error_code: 'TEXT',
      error_message: 'TEXT',
      started_at: 'INTEGER NOT NULL',
      completed_at: 'INTEGER',
      created_at: 'INTEGER NOT NULL',
    },
    constraints: [
      'UNIQUE(project_id, batch_id, idempotency_key)',
      'UNIQUE(project_id, batch_id, attempt_number)',
    ],
  },
  {
    name: 'project_event_storage_accounting',
    columns: {
      project_id: 'TEXT NOT NULL',
      category: 'TEXT NOT NULL',
      record_count: 'INTEGER NOT NULL',
      estimated_bytes: 'INTEGER NOT NULL',
      oldest_created_at: 'INTEGER',
      newest_created_at: 'INTEGER',
      measured_at: 'INTEGER NOT NULL',
    },
    constraints: ['PRIMARY KEY (project_id, category)'],
  },
];

const PROJECT_EVENT_INDEX_SCHEMAS: readonly MigrationIndexSchema[] = [
  {
    name: 'idx_project_events_project_received',
    table: 'project_events',
    columns: 'project_id, received_at DESC, id',
  },
  {
    name: 'idx_project_events_project_source_type',
    table: 'project_events',
    columns: 'project_id, source, event_type, received_at DESC, id',
  },
  {
    name: 'idx_project_events_project_subject',
    table: 'project_events',
    columns: 'project_id, subject_type, subject_id, received_at DESC, id',
  },
  {
    name: 'idx_project_events_project_severity',
    table: 'project_events',
    columns: 'project_id, severity, received_at DESC, id',
  },
  {
    name: 'idx_project_event_subscriptions_project_state',
    table: 'project_event_subscriptions',
    columns: 'project_id, lifecycle_state, updated_at DESC, id',
  },
  {
    name: 'idx_project_event_subscriptions_project_expiry',
    table: 'project_event_subscriptions',
    columns: 'project_id, lifecycle_state, expires_at, id',
  },
  {
    name: 'idx_project_event_subscriptions_project_owner',
    table: 'project_event_subscriptions',
    columns: 'project_id, owner_type, owner_id, updated_at DESC, id',
  },
  {
    name: 'idx_project_event_subscription_match_keys_lookup',
    table: 'project_event_subscription_match_keys',
    columns: 'project_id, match_key, subscription_id',
  },
  {
    name: 'idx_project_event_matches_project_event',
    table: 'project_event_matches',
    columns: 'project_id, event_id, matched_at DESC, id',
  },
  {
    name: 'idx_project_event_matches_project_subscription',
    table: 'project_event_matches',
    columns: 'project_id, subscription_id, matched_at DESC, id',
  },
  {
    name: 'idx_project_event_delivery_batches_project_state',
    table: 'project_event_delivery_batches',
    columns: 'project_id, state, updated_at DESC, id',
  },
  {
    name: 'idx_project_event_delivery_batches_project_subscription',
    table: 'project_event_delivery_batches',
    columns: 'project_id, subscription_id, updated_at DESC, id',
  },
  {
    name: 'idx_project_event_delivery_attempts_project_batch',
    table: 'project_event_delivery_attempts',
    columns: 'project_id, batch_id, attempt_number, id',
  },
  {
    name: 'idx_project_event_delivery_attempts_project_state',
    table: 'project_event_delivery_attempts',
    columns: 'project_id, state, created_at DESC, id',
  },
  {
    name: 'idx_project_event_storage_accounting_project_measured',
    table: 'project_event_storage_accounting',
    columns: 'project_id, measured_at DESC, category',
  },
];

function runProjectEventSubscriptionMigration(sql: SqlStorage): void {
  for (const schema of PROJECT_EVENT_TABLE_SCHEMAS) {
    createTable(sql, schema);
  }
  for (const schema of PROJECT_EVENT_INDEX_SCHEMAS) {
    createIndex(sql, schema);
  }
}

/**
 * Ordered list of migrations. New migrations MUST be appended to the end.
 * Never remove or reorder existing migrations.
 */
export const MIGRATIONS: Migration[] = [
  {
    name: '001-initial-schema',
    run: (sql) => {
      // Chat sessions
      sql.exec(`
        CREATE TABLE chat_sessions (
          id TEXT PRIMARY KEY,
          workspace_id TEXT,
          topic TEXT,
          status TEXT NOT NULL DEFAULT 'active',
          message_count INTEGER NOT NULL DEFAULT 0,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
          updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
        )
      `);
      sql.exec(`CREATE INDEX idx_chat_sessions_status ON chat_sessions(status)`);
      sql.exec(`CREATE INDEX idx_chat_sessions_started_at ON chat_sessions(started_at DESC)`);
      sql.exec(`CREATE INDEX idx_chat_sessions_workspace ON chat_sessions(workspace_id)`);

      // Chat messages (append-only)
      sql.exec(`
        CREATE TABLE chat_messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          tool_metadata TEXT,
          created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
        )
      `);
      sql.exec(
        `CREATE INDEX idx_chat_messages_session_created ON chat_messages(session_id, created_at)`
      );

      // Task status events (moved from D1 for per-project isolation)
      sql.exec(`
        CREATE TABLE task_status_events (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          from_status TEXT,
          to_status TEXT NOT NULL,
          actor_type TEXT NOT NULL,
          actor_id TEXT,
          reason TEXT,
          created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
        )
      `);
      sql.exec(
        `CREATE INDEX idx_task_status_events_task ON task_status_events(task_id, created_at)`
      );

      // Activity events
      sql.exec(`
        CREATE TABLE activity_events (
          id TEXT PRIMARY KEY,
          event_type TEXT NOT NULL,
          actor_type TEXT NOT NULL,
          actor_id TEXT,
          workspace_id TEXT,
          session_id TEXT,
          task_id TEXT,
          payload TEXT,
          created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
        )
      `);
      sql.exec(`CREATE INDEX idx_activity_events_created ON activity_events(created_at DESC)`);
      sql.exec(
        `CREATE INDEX idx_activity_events_type ON activity_events(event_type, created_at DESC)`
      );
    },
  },
  {
    name: '002-add-task-id-to-sessions',
    run: (sql) => {
      sql.exec(`ALTER TABLE chat_sessions ADD COLUMN task_id TEXT`);
      sql.exec(`CREATE INDEX idx_chat_sessions_task_id ON chat_sessions(task_id)`);
    },
  },
  {
    name: '003-add-do-meta',
    run: (sql) => {
      sql.exec(`
        CREATE TABLE do_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )
      `);
    },
  },
  {
    name: '004-add-agent-completed-at',
    run: (sql) => {
      sql.exec(`ALTER TABLE chat_sessions ADD COLUMN agent_completed_at INTEGER`);
    },
  },
  {
    name: '005-idle-cleanup-schedule',
    run: (sql) => {
      sql.exec(`
        CREATE TABLE idle_cleanup_schedule (
          session_id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          task_id TEXT,
          cleanup_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
        )
      `);
      sql.exec(
        `CREATE INDEX idx_idle_cleanup_schedule_cleanup_at ON idle_cleanup_schedule(cleanup_at)`
      );
    },
  },
  {
    name: '006-idle-cleanup-retry-count',
    run: (sql) => {
      sql.exec(
        `ALTER TABLE idle_cleanup_schedule ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0`
      );
    },
  },
  {
    name: '007-add-message-sequence',
    run: (sql) => {
      // Add monotonic sequence column to fix ordering of messages with identical
      // created_at timestamps. Streaming chunks from Claude Code often arrive
      // within the same millisecond, causing undefined SQLite sort order.
      sql.exec(`ALTER TABLE chat_messages ADD COLUMN sequence INTEGER`);
      // Backfill existing rows: assign sequence based on rowid (insertion order).
      // DO SQLite does not auto-VACUUM, so rowid is stable.
      sql.exec(`UPDATE chat_messages SET sequence = rowid WHERE sequence IS NULL`);
      // Drop old index — now redundant since the new composite index covers
      // (session_id, created_at) as a prefix.
      sql.exec(`DROP INDEX IF EXISTS idx_chat_messages_session_created`);
      // New composite index for deterministic ordering
      sql.exec(
        `CREATE INDEX idx_chat_messages_session_seq ON chat_messages(session_id, created_at, sequence)`
      );
    },
  },
  {
    name: '008-acp-sessions',
    run: (sql) => {
      // ACP sessions — DO-owned session lifecycle (spec 027)
      sql.exec(`
        CREATE TABLE acp_sessions (
          id TEXT PRIMARY KEY,
          chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
          workspace_id TEXT,
          node_id TEXT,
          acp_sdk_session_id TEXT,
          parent_session_id TEXT REFERENCES acp_sessions(id),
          status TEXT NOT NULL DEFAULT 'pending',
          agent_type TEXT,
          initial_prompt TEXT,
          error_message TEXT,
          last_heartbeat_at INTEGER,
          fork_depth INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
          updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
          assigned_at INTEGER,
          started_at INTEGER,
          completed_at INTEGER,
          interrupted_at INTEGER
        )
      `);
      sql.exec(`CREATE INDEX idx_acp_sessions_chat ON acp_sessions(chat_session_id)`);
      sql.exec(`CREATE INDEX idx_acp_sessions_workspace ON acp_sessions(workspace_id)`);
      sql.exec(`CREATE INDEX idx_acp_sessions_node ON acp_sessions(node_id)`);
      sql.exec(`CREATE INDEX idx_acp_sessions_parent ON acp_sessions(parent_session_id)`);
      sql.exec(`CREATE INDEX idx_acp_sessions_status ON acp_sessions(status)`);

      // ACP session events — audit log of state transitions
      sql.exec(`
        CREATE TABLE acp_session_events (
          id TEXT PRIMARY KEY,
          acp_session_id TEXT NOT NULL REFERENCES acp_sessions(id) ON DELETE CASCADE,
          from_status TEXT,
          to_status TEXT NOT NULL,
          actor_type TEXT NOT NULL,
          actor_id TEXT,
          reason TEXT,
          metadata TEXT,
          created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
        )
      `);
      sql.exec(
        `CREATE INDEX idx_acp_session_events_session ON acp_session_events(acp_session_id, created_at)`
      );
    },
  },
  {
    name: '009-add-updated-at-index',
    run: (sql) => {
      // Index for ordering sessions by last activity (most recent messages first)
      sql.exec(`CREATE INDEX idx_chat_sessions_updated_at ON chat_sessions(updated_at DESC)`);
    },
  },
  {
    name: '010-workspace-activity-tracking',
    run: (sql) => {
      // Track last terminal activity per workspace for idle detection.
      // Messages are tracked via chat_messages.created_at; terminal activity
      // needs a separate signal since terminal WebSocket traffic bypasses the DO.
      sql.exec(`
        CREATE TABLE workspace_activity (
          workspace_id TEXT PRIMARY KEY,
          session_id TEXT,
          last_terminal_activity_at INTEGER,
          last_message_at INTEGER,
          created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
        )
      `);
    },
  },
  {
    name: '011-message-materialization-fts5',
    run: (sql) => {
      // Materialized grouped messages — concatenated streaming tokens per logical message.
      // Populated when a session stops; enables FTS5 full-text search across token boundaries.
      // Uses IF NOT EXISTS for idempotency against partial migration execution.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS chat_messages_grouped (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )
      `);
      sql.exec(
        `CREATE INDEX IF NOT EXISTS idx_grouped_messages_session ON chat_messages_grouped(session_id, created_at)`
      );

      // FTS5 virtual table for full-text search on grouped message content.
      // content= links to chat_messages_grouped so we can join back for metadata.
      // tokenize="unicode61" provides good multilingual tokenization with stemming.
      // FTS5 is supported in DO SQLite — verified on staging deployment.
      // If FTS5 is unavailable, searchMessagesFts() catches the error and falls back to LIKE.
      try {
        sql.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS chat_messages_grouped_fts
          USING fts5(content, content='chat_messages_grouped', content_rowid='rowid', tokenize='unicode61')
        `);
      } catch (e) {
        // FTS5 may not be available in all SQLite builds.
        // The system degrades gracefully — searchMessagesFts() catches errors and falls back to LIKE.
        log.error('migrations.fts5_virtual_table_failed', {
          error: String(e),
        });
      }

      // Track which sessions have been materialized (NULL = not yet).
      // ALTER TABLE ADD COLUMN is idempotent in SQLite if the column already exists (throws error).
      try {
        sql.exec(`ALTER TABLE chat_sessions ADD COLUMN materialized_at INTEGER`);
      } catch {
        // Column already exists from a partial previous run — safe to ignore.
      }
    },
  },
  {
    name: '012-chat-session-ideas',
    run: (sql) => {
      // Many-to-many junction between chat sessions and ideas (tasks).
      // Enables linking multiple ideas to a session and tracking which
      // sessions discussed a given idea.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS chat_session_ideas (
          session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
          context TEXT,
          PRIMARY KEY (session_id, task_id)
        )
      `);
      sql.exec(`CREATE INDEX IF NOT EXISTS idx_csi_task ON chat_session_ideas(task_id)`);
    },
  },
  {
    name: '013-cached-commands',
    run: (sql) => {
      // Per-project cache of agent slash commands discovered during ACP sessions.
      // Allows the SlashCommandPalette to show known commands before a session starts.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS cached_commands (
          agent_type TEXT NOT NULL,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
          PRIMARY KEY (agent_type, name)
        )
      `);
    },
  },
  {
    name: '014-user-message-content-dedup-index',
    run: (sql) => {
      // Partial index for content-based dedup of user messages in persistMessageBatch.
      // The VM agent batch-persists user messages with a different ID than the one
      // already stored via the DO WebSocket (message.send). This index makes the
      // content-dedup SELECT a point lookup instead of a full session scan.
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_chat_messages_user_content
          ON chat_messages(session_id, content)
          WHERE role = 'user'
      `);
    },
  },
  {
    name: '015-session-inbox',
    run: (sql) => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS session_inbox (
          id TEXT PRIMARY KEY,
          target_session_id TEXT NOT NULL,
          source_task_id TEXT,
          message_type TEXT NOT NULL,
          content TEXT NOT NULL,
          priority TEXT NOT NULL DEFAULT 'normal',
          created_at INTEGER NOT NULL,
          delivered_at INTEGER,
          FOREIGN KEY (target_session_id) REFERENCES chat_sessions(id)
        )
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_inbox_pending
          ON session_inbox(target_session_id, delivered_at)
          WHERE delivered_at IS NULL
      `);
    },
  },
  {
    name: '016-knowledge-graph',
    run: (sql) => {
      // Knowledge entities (nodes in the graph)
      sql.exec(`
        CREATE TABLE IF NOT EXISTS knowledge_entities (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          entity_type TEXT NOT NULL,
          description TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_knowledge_entities_type
          ON knowledge_entities(entity_type)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_knowledge_entities_updated
          ON knowledge_entities(updated_at DESC)
      `);

      // Observations (facts attached to entities)
      sql.exec(`
        CREATE TABLE IF NOT EXISTS knowledge_observations (
          id TEXT PRIMARY KEY,
          entity_id TEXT NOT NULL,
          content TEXT NOT NULL,
          confidence REAL NOT NULL DEFAULT 0.7,
          source_type TEXT NOT NULL DEFAULT 'inferred',
          source_session_id TEXT,
          created_at INTEGER NOT NULL,
          last_confirmed_at INTEGER NOT NULL,
          superseded_by TEXT,
          is_active INTEGER NOT NULL DEFAULT 1,
          FOREIGN KEY (entity_id) REFERENCES knowledge_entities(id) ON DELETE CASCADE
        )
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_knowledge_obs_entity
          ON knowledge_observations(entity_id, is_active)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_knowledge_obs_source
          ON knowledge_observations(source_type)
      `);

      // Relations between entities
      sql.exec(`
        CREATE TABLE IF NOT EXISTS knowledge_relations (
          id TEXT PRIMARY KEY,
          source_entity_id TEXT NOT NULL,
          target_entity_id TEXT NOT NULL,
          relation_type TEXT NOT NULL,
          description TEXT,
          created_at INTEGER NOT NULL,
          FOREIGN KEY (source_entity_id) REFERENCES knowledge_entities(id) ON DELETE CASCADE,
          FOREIGN KEY (target_entity_id) REFERENCES knowledge_entities(id) ON DELETE CASCADE
        )
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_knowledge_rel_source
          ON knowledge_relations(source_entity_id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_knowledge_rel_target
          ON knowledge_relations(target_entity_id)
      `);

      // FTS5 for searching observations
      try {
        sql.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_observations_fts
          USING fts5(content, content='knowledge_observations', content_rowid='rowid', tokenize='unicode61')
        `);
      } catch {
        // FTS5 may already exist from a partial migration
      }
    },
  },
  {
    name: '017-agent-mailbox',
    run: (sql) => {
      // Extend the existing session_inbox table (migration 015) into a full
      // durable mailbox with message classes, delivery state machine, and ack tracking.
      // Uses ALTER TABLE ADD COLUMN so existing mailbox rows are preserved.

      // message_class: escalating urgency (notify, deliver, interrupt, preempt_and_replan, shutdown_with_final_prompt)
      try {
        sql.exec(
          `ALTER TABLE session_inbox ADD COLUMN message_class TEXT NOT NULL DEFAULT 'notify'`
        );
      } catch {
        /* already exists */
      }

      // delivery_state: queued → delivered → acked → expired
      try {
        sql.exec(
          `ALTER TABLE session_inbox ADD COLUMN delivery_state TEXT NOT NULL DEFAULT 'queued'`
        );
      } catch {
        /* already exists */
      }

      // Sender identity
      try {
        sql.exec(`ALTER TABLE session_inbox ADD COLUMN sender_type TEXT NOT NULL DEFAULT 'system'`);
      } catch {
        /* already exists */
      }
      try {
        sql.exec(`ALTER TABLE session_inbox ADD COLUMN sender_id TEXT`);
      } catch {
        /* already exists */
      }

      // Ack tracking
      try {
        sql.exec(`ALTER TABLE session_inbox ADD COLUMN ack_required INTEGER NOT NULL DEFAULT 0`);
      } catch {
        /* already exists */
      }
      try {
        sql.exec(`ALTER TABLE session_inbox ADD COLUMN acked_at INTEGER`);
      } catch {
        /* already exists */
      }
      try {
        sql.exec(`ALTER TABLE session_inbox ADD COLUMN ack_timeout_ms INTEGER`);
      } catch {
        /* already exists */
      }

      // Expiry
      try {
        sql.exec(`ALTER TABLE session_inbox ADD COLUMN expires_at INTEGER`);
      } catch {
        /* already exists */
      }

      // Delivery tracking
      try {
        sql.exec(
          `ALTER TABLE session_inbox ADD COLUMN delivery_attempts INTEGER NOT NULL DEFAULT 0`
        );
      } catch {
        /* already exists */
      }
      try {
        sql.exec(`ALTER TABLE session_inbox ADD COLUMN last_delivery_at INTEGER`);
      } catch {
        /* already exists */
      }

      // Structured metadata (JSON)
      try {
        sql.exec(`ALTER TABLE session_inbox ADD COLUMN metadata TEXT`);
      } catch {
        /* already exists */
      }

      // Indexes for efficient delivery sweep queries
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_inbox_delivery_sweep
          ON session_inbox(delivery_state, message_class, created_at)
          WHERE delivery_state IN ('queued', 'delivered')
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_inbox_target_state
          ON session_inbox(target_session_id, delivery_state)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_inbox_expires
          ON session_inbox(expires_at)
          WHERE expires_at IS NOT NULL AND delivery_state NOT IN ('acked', 'expired')
      `);
    },
  },
  {
    name: '018-mission-state-handoffs',
    run: (sql) => {
      // Mission state entries — shared facts, decisions, risks, contracts for a mission
      sql.exec(`
        CREATE TABLE IF NOT EXISTS mission_state_entries (
          id TEXT PRIMARY KEY,
          mission_id TEXT NOT NULL,
          entry_type TEXT NOT NULL,
          title TEXT NOT NULL,
          content TEXT,
          source_task_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_mission_state_entries_mission
          ON mission_state_entries(mission_id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_mission_state_entries_type
          ON mission_state_entries(mission_id, entry_type)
      `);

      // Handoff packets — structured inter-task communication envelopes
      sql.exec(`
        CREATE TABLE IF NOT EXISTS handoff_packets (
          id TEXT PRIMARY KEY,
          mission_id TEXT NOT NULL,
          from_task_id TEXT NOT NULL,
          to_task_id TEXT,
          summary TEXT NOT NULL,
          facts TEXT,
          open_questions TEXT,
          artifact_refs TEXT,
          suggested_actions TEXT,
          created_at INTEGER NOT NULL
        )
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_handoff_packets_mission
          ON handoff_packets(mission_id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_handoff_packets_from_task
          ON handoff_packets(from_task_id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_handoff_packets_to_task
          ON handoff_packets(to_task_id)
          WHERE to_task_id IS NOT NULL
      `);
    },
  },
  {
    name: '019-project-policies',
    run: (sql) => {
      // Project policies — structured dynamic policies per project (Phase 4: Policy Propagation)
      sql.exec(`
        CREATE TABLE IF NOT EXISTS project_policies (
          id TEXT PRIMARY KEY,
          category TEXT NOT NULL,
          title TEXT NOT NULL,
          content TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'explicit',
          source_session_id TEXT,
          confidence REAL NOT NULL DEFAULT 0.8,
          active INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_policies_active
          ON project_policies(active)
          WHERE active = 1
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_policies_category
          ON project_policies(category, active)
      `);
    },
  },
  {
    name: '020-session-attention-markers',
    run: (sql) => {
      // Durable attention markers — current product state about whether a
      // session needs human or system action. Separate from notifications
      // (delivery/inbox) and task lifecycle status.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS session_attention_markers (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
          task_id TEXT,
          workspace_id TEXT,
          kind TEXT NOT NULL,
          source TEXT NOT NULL,
          source_event_id TEXT,
          source_message_id TEXT,
          source_notification_id TEXT,
          reason TEXT,
          metadata TEXT,
          created_at INTEGER NOT NULL,
          expires_at INTEGER,
          resolved_at INTEGER,
          resolved_by_message_id TEXT,
          resolved_by_actor_type TEXT,
          resolved_reason TEXT
        )
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_attention_active
          ON session_attention_markers(session_id, resolved_at, created_at DESC)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_attention_expiry
          ON session_attention_markers(expires_at)
          WHERE resolved_at IS NULL AND expires_at IS NOT NULL
      `);
    },
  },
  {
    name: '021-session-state-mirror',
    run: (sql) => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS session_state (
          session_id TEXT PRIMARY KEY,
          activity TEXT NOT NULL DEFAULT 'idle',
          activity_at INTEGER NOT NULL,
          status_error TEXT,
          current_plan_json TEXT,
          plan_updated_at INTEGER,
          prompt_started_at INTEGER,
          last_stop_reason TEXT,
          agent_type TEXT,
          restart_count INTEGER NOT NULL DEFAULT 0
        )
      `);
    },
  },
  {
    name: '022-activity-session-index',
    run: (sql) => {
      sql.exec(
        `CREATE INDEX IF NOT EXISTS idx_activity_events_session ON activity_events(session_id, created_at DESC) WHERE session_id IS NOT NULL`
      );
    },
  },
  {
    name: '023-session-creator',
    run: (sql) => {
      sql.exec(`ALTER TABLE chat_sessions ADD COLUMN created_by_user_id TEXT`);
      sql.exec(
        `CREATE INDEX IF NOT EXISTS idx_chat_sessions_created_by ON chat_sessions(created_by_user_id)`
      );
    },
  },
  {
    // Origin tag for SAM-injected messages (e.g. the get_instructions reminder)
    // so the UI can collapse them. Additive column; NULL/absent = normal user
    // message. No DROP/recreate (rule 31 — chat_messages is a CASCADE parent).
    name: '024-chat-message-origin',
    run: (sql) => {
      sql.exec(`ALTER TABLE chat_messages ADD COLUMN origin TEXT`);
    },
  },
  {
    // Legacy messages could be inserted with NULL expiry when callers omitted
    // ttlMs. Backfill in place; the WHERE clause is mandatory for DO migration
    // safety and leaves finite caller-provided expiries untouched.
    name: '025-mailbox-null-ttl-backfill',
    run: (sql) => {
      sql.exec(
        `UPDATE session_inbox
         SET expires_at = created_at + ?
         WHERE expires_at IS NULL`,
        MAILBOX_DEFAULTS.TTL_MS
      );
    },
  },
  {
    name: '026-delivery-aware-attention-expiry',
    run: (sql) => {
      sql.exec(`ALTER TABLE session_attention_markers ADD COLUMN notification_user_id TEXT`);
      sql.exec(`ALTER TABLE session_attention_markers ADD COLUMN next_escalation_at INTEGER`);
      sql.exec(
        `ALTER TABLE session_attention_markers ADD COLUMN escalation_count INTEGER NOT NULL DEFAULT 0`
      );
      sql.exec(`ALTER TABLE session_attention_markers ADD COLUMN max_expires_at INTEGER`);
      sql.exec(`ALTER TABLE session_attention_markers ADD COLUMN resolved_answer TEXT`);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_attention_escalation
          ON session_attention_markers(next_escalation_at)
          WHERE resolved_at IS NULL AND next_escalation_at IS NOT NULL
        `);
    },
  },
  {
    // Worker-owned durable prompt delivery and checkpoint episode foundation.
    // session_inbox remains the only queue; these columns add attempt/receipt
    // reconciliation without creating a competing delivery store.
    name: '027-durable-prompt-delivery-checkpoints',
    run: (sql) => {
      sql.exec(`ALTER TABLE session_state ADD COLUMN prompt_epoch INTEGER`);

      sql.exec(
        `ALTER TABLE session_inbox ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'agent_mailbox'`
      );
      sql.exec(`ALTER TABLE session_inbox ADD COLUMN prompt_message_id TEXT`);
      sql.exec(`ALTER TABLE session_inbox ADD COLUMN next_attempt_at INTEGER`);
      sql.exec(`ALTER TABLE session_inbox ADD COLUMN last_error TEXT`);
      sql.exec(`ALTER TABLE session_inbox ADD COLUMN terminal_reason TEXT`);
      sql.exec(`ALTER TABLE session_inbox ADD COLUMN attempt_id TEXT`);
      sql.exec(`ALTER TABLE session_inbox ADD COLUMN attempt_started_at INTEGER`);
      sql.exec(`ALTER TABLE session_inbox ADD COLUMN runtime_identity TEXT`);
      sql.exec(`ALTER TABLE session_inbox ADD COLUMN receipt_state TEXT`);
      sql.exec(`ALTER TABLE session_inbox ADD COLUMN receipt_runtime_identity TEXT`);
      sql.exec(`ALTER TABLE session_inbox ADD COLUMN receipt_checked_at INTEGER`);
      sql.exec(`ALTER TABLE session_inbox ADD COLUMN accepted_at INTEGER`);
      sql.exec(`ALTER TABLE session_inbox ADD COLUMN adapter_protocol_version INTEGER`);
      sql.exec(`ALTER TABLE session_inbox ADD COLUMN receipt_supported INTEGER`);
      sql.exec(`ALTER TABLE session_inbox ADD COLUMN durable_delivery INTEGER NOT NULL DEFAULT 0`);

      sql.exec(`
        UPDATE session_inbox
        SET prompt_message_id = id
        WHERE prompt_message_id IS NULL
      `);
      sql.exec(`
        UPDATE session_inbox
        SET next_attempt_at = created_at
        WHERE next_attempt_at IS NULL AND delivery_state = 'queued'
      `);

      sql.exec(`
        CREATE INDEX idx_inbox_delivery_due
        ON session_inbox(delivery_state, next_attempt_at, created_at)
        WHERE delivery_state IN ('queued', 'retry_wait')
      `);
      sql.exec(`
        CREATE INDEX idx_inbox_delivery_claims
        ON session_inbox(delivery_state, attempt_started_at)
        WHERE delivery_state = 'delivering'
      `);

      sql.exec(`
        CREATE TABLE checkpoint_episodes (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          task_id TEXT,
          workspace_id TEXT,
          acp_session_id TEXT NOT NULL,
          prompt_epoch INTEGER NOT NULL,
          reason TEXT NOT NULL,
          state TEXT NOT NULL,
          progress_envelope_json TEXT,
          mailbox_message_id TEXT,
          prompt_delivery_id TEXT,
          preempt_requested_at INTEGER,
          preempt_accepted_at INTEGER,
          ready_observed_at INTEGER,
          resume_accepted_at INTEGER,
          completed_at INTEGER,
          failed_at INTEGER,
          attempt_count INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(acp_session_id, prompt_epoch)
        )
      `);
      sql.exec(`
        CREATE INDEX idx_checkpoint_episodes_session
        ON checkpoint_episodes(session_id, created_at DESC)
      `);
      sql.exec(`
        CREATE INDEX idx_checkpoint_episodes_state
        ON checkpoint_episodes(state, updated_at)
      `);
    },
  },
  {
    name: '028-idle-cleanup-attention-state',
    run: (sql) => {
      sql.exec(`ALTER TABLE idle_cleanup_schedule ADD COLUMN terminal_state TEXT`);
      sql.exec(`ALTER TABLE idle_cleanup_schedule ADD COLUMN terminal_reason TEXT`);
      sql.exec(`ALTER TABLE idle_cleanup_schedule ADD COLUMN terminal_at INTEGER`);
      sql.exec(`ALTER TABLE idle_cleanup_schedule ADD COLUMN last_error TEXT`);
      sql.exec(`ALTER TABLE idle_cleanup_schedule ADD COLUMN failure_notified_at INTEGER`);
      sql.exec(`ALTER TABLE idle_cleanup_schedule ADD COLUMN attention_marker_id TEXT`);
      sql.exec(`
        CREATE INDEX idx_idle_cleanup_schedule_active_cleanup_at
        ON idle_cleanup_schedule(cleanup_at)
        WHERE terminal_state IS NULL
      `);
      sql.exec(`
        CREATE INDEX idx_idle_cleanup_schedule_terminal
        ON idle_cleanup_schedule(terminal_state, terminal_at)
        WHERE terminal_state IS NOT NULL
      `);
    },
  },
  {
    // Reconciled session-activity state: provenance + terminal-transition
    // reason on the authoritative row, plus bounded probe accounting so a
    // stale working state can be reconciled against the vm-agent instead of
    // trusted indefinitely. Additive columns only (.claude/rules/31).
    name: '029-session-activity-reconciliation',
    run: (sql) => {
      sql.exec(`ALTER TABLE session_state ADD COLUMN activity_source TEXT`);
      sql.exec(`ALTER TABLE session_state ADD COLUMN activity_reason TEXT`);
      sql.exec(`ALTER TABLE session_state ADD COLUMN activity_probe_at INTEGER`);
      sql.exec(
        `ALTER TABLE session_state ADD COLUMN activity_probe_attempts INTEGER NOT NULL DEFAULT 0`
      );
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_session_state_working_activity
        ON session_state(activity, activity_at)
      `);
    },
  },
  {
    // Normalize harness-owned work into bounded metadata. Raw harness payloads
    // intentionally have no persistence column.
    //
    // Numbered 030 (not 029) because PR #1840's
    // `029-session-activity-reconciliation` landed on main first and is already
    // applied in production. This ledger is keyed by NAME
    // (`runMigrations` skips already-applied names), and this migration has
    // never been applied in any environment — the authoring branch never
    // deployed — so appending it after 029 is safe for both a clean bootstrap
    // and an existing deployment. See .claude/rules/07-env-and-urls.md.
    name: '030-harness-work-and-task-waits',
    run: (sql) => {
      // Each ADD COLUMN is individually guarded so a partial previous run — or a
      // Durable Object that somehow recorded this migration under its
      // pre-renumber name — cannot wedge the DO constructor with a
      // `duplicate column name` error on every subsequent RPC. Same pattern as
      // migrations 011 and 017.
      for (const statement of [
        `ALTER TABLE session_state ADD COLUMN runtime_work_state TEXT CHECK (runtime_work_state IN ('inactive', 'active', 'settling'))`,
        `ALTER TABLE session_state ADD COLUMN runtime_work_count INTEGER CHECK (runtime_work_count IS NULL OR runtime_work_count >= 0)`,
        `ALTER TABLE session_state ADD COLUMN runtime_work_source TEXT`,
        `ALTER TABLE session_state ADD COLUMN runtime_work_updated_at INTEGER`,
        `ALTER TABLE session_state ADD COLUMN runtime_work_progress_at INTEGER`,
      ]) {
        try {
          sql.exec(statement);
        } catch {
          // Column already exists from a partial previous run — safe to ignore.
        }
      }

      sql.exec(`
				CREATE TABLE IF NOT EXISTS task_wait_subscriptions (
					id TEXT PRIMARY KEY,
					parent_task_id TEXT NOT NULL,
					parent_session_id TEXT NOT NULL,
					wait_condition TEXT NOT NULL CHECK (wait_condition IN ('all', 'any')),
					state TEXT NOT NULL CHECK (state IN ('active', 'resolved', 'cancelled')),
					child_count INTEGER NOT NULL CHECK (child_count > 0),
					wake_deadline INTEGER NOT NULL,
					next_reconcile_at INTEGER NOT NULL,
					wake_delivery_id TEXT NOT NULL UNIQUE,
					resolution_reason TEXT,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL,
					resolved_at INTEGER
				)
			`);
      sql.exec(`
			CREATE UNIQUE INDEX IF NOT EXISTS idx_task_wait_active_parent
				ON task_wait_subscriptions(parent_task_id)
				WHERE state = 'active'
			`);
      sql.exec(`
				CREATE INDEX IF NOT EXISTS idx_task_wait_due
				ON task_wait_subscriptions(next_reconcile_at, wake_deadline)
				WHERE state = 'active'
			`);
      sql.exec(`
				CREATE TABLE IF NOT EXISTS task_wait_children (
					subscription_id TEXT NOT NULL REFERENCES task_wait_subscriptions(id) ON DELETE CASCADE,
					child_task_id TEXT NOT NULL,
					observed_status TEXT,
					observed_at INTEGER,
					PRIMARY KEY (subscription_id, child_task_id)
				)
			`);
      sql.exec(`
				CREATE INDEX IF NOT EXISTS idx_task_wait_child
				ON task_wait_children(child_task_id, subscription_id)
      `);
    },
  },
  {
    // Replay hardening for the task-wait tables created in 030. Kept as a
    // separate additive migration (rather than folded into 030) so any
    // Durable Object that recorded 030 still receives these columns.
    //
    // Numbered 031 for the same reason 030 was renumbered: PR #1840's
    // `029-session-activity-reconciliation` claimed 029 on main first.
    name: '031-task-wait-replay-hardening',
    run: (sql) => {
      for (const statement of [
        `ALTER TABLE task_wait_subscriptions ADD COLUMN idempotency_key TEXT NOT NULL DEFAULT ''`,
        `ALTER TABLE task_wait_subscriptions ADD COLUMN wake_content TEXT`,
        `ALTER TABLE task_wait_subscriptions ADD COLUMN wake_attempts INTEGER NOT NULL DEFAULT 0 CHECK (wake_attempts >= 0)`,
      ]) {
        try {
          sql.exec(statement);
        } catch {
          // Column already exists from a partial previous run — safe to ignore.
        }
      }
      sql.exec(`
        UPDATE task_wait_subscriptions
        SET idempotency_key = 'legacy-' || id
        WHERE idempotency_key = ''
      `);
      sql.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_task_wait_idempotency
        ON task_wait_subscriptions(parent_task_id, idempotency_key)
      `);
    },
  },
  {
    name: '032-message-comment-threads',
    run: (sql) => {
      sql.exec(`
        CREATE TABLE comment_threads (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
          anchor_kind TEXT NOT NULL DEFAULT 'message' CHECK (anchor_kind = 'message'),
          message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
          quote TEXT,
          body TEXT NOT NULL,
          author_type TEXT NOT NULL CHECK (author_type IN ('human', 'agent')),
          author_id TEXT NOT NULL,
          author_name TEXT,
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'sent', 'resolved')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          sequence INTEGER NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          client_mutation_id TEXT,
          client_mutation_fingerprint TEXT,
          sent_at INTEGER,
          sent_by_type TEXT CHECK (sent_by_type IS NULL OR sent_by_type IN ('human', 'agent')),
          sent_by_id TEXT,
          sent_by_name TEXT,
          resolved_at INTEGER,
          resolved_by_type TEXT CHECK (resolved_by_type IS NULL OR resolved_by_type IN ('human', 'agent')),
          resolved_by_id TEXT,
          resolved_by_name TEXT,
          reopened_at INTEGER,
          reopened_by_type TEXT CHECK (reopened_by_type IS NULL OR reopened_by_type IN ('human', 'agent')),
          reopened_by_id TEXT,
          reopened_by_name TEXT,
          UNIQUE(session_id, client_mutation_id)
        )
      `);
      sql.exec(`
        CREATE INDEX idx_comment_threads_session_sequence
        ON comment_threads(session_id, sequence)
      `);
      sql.exec(`
        CREATE INDEX idx_comment_threads_message
        ON comment_threads(session_id, message_id, sequence)
      `);
      sql.exec(`
        CREATE INDEX idx_comment_threads_status
        ON comment_threads(session_id, status, sequence)
      `);

      sql.exec(`
        CREATE TABLE comment_replies (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES comment_threads(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
          body TEXT NOT NULL,
          author_type TEXT NOT NULL CHECK (author_type IN ('human', 'agent')),
          author_id TEXT NOT NULL,
          author_name TEXT,
          created_at INTEGER NOT NULL,
          sequence INTEGER NOT NULL,
          client_mutation_id TEXT,
          client_mutation_fingerprint TEXT,
          UNIQUE(thread_id, client_mutation_id)
        )
      `);
      sql.exec(`
        CREATE INDEX idx_comment_replies_thread_sequence
        ON comment_replies(thread_id, sequence)
      `);
      sql.exec(`
        CREATE INDEX idx_comment_replies_session
        ON comment_replies(session_id, thread_id)
      `);

      sql.exec(`
        CREATE TABLE comment_status_mutations (
          thread_id TEXT NOT NULL REFERENCES comment_threads(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
          client_mutation_id TEXT NOT NULL,
          target_status TEXT NOT NULL CHECK (target_status IN ('open', 'sent', 'resolved')),
          thread_version INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (thread_id, client_mutation_id)
        )
      `);
      sql.exec(`
        CREATE INDEX idx_comment_status_mutations_session
        ON comment_status_mutations(session_id, created_at)
      `);
    },
  },
  {
    name: '033-library-file-comment-threads',
    run: (sql) => {
      // Library file comments live in their OWN tables, entirely separate from the
      // message comment tables created in migration 032.
      //
      // The obvious alternative — widening `comment_threads` to allow a
      // `library_file` anchor — cannot be done additively: SQLite cannot change a
      // CHECK constraint or remove a NOT NULL in place, so it would require recreating
      // `comment_threads` and its two CASCADE children. Durable Object SQLite has no
      // point-in-time recovery, so dropping a table here is unrecoverable
      // (.claude/rules/31-migration-safety.md, `pnpm quality:do-migration-safety`).
      //
      // Separate tables also keep message-comment session isolation intact by
      // construction: a file thread simply cannot be reached by a session-scoped
      // query, so no message-comment code path needs to learn about nullable
      // session_id. The two anchor kinds are joined at the type layer
      // (`CommentAnchor` in packages/shared/src/types/comments.ts), not in storage.
      //
      // Phase 2 anchor kinds for other file types extend `library_file_comment_threads`
      // additively (new nullable columns), never by widening the message tables.

      sql.exec(`
        CREATE TABLE IF NOT EXISTS library_file_comment_threads (
          id TEXT PRIMARY KEY,
          file_id TEXT NOT NULL,
          anchor_kind TEXT NOT NULL DEFAULT 'library_file' CHECK (anchor_kind = 'library_file'),
          quote TEXT,
          body TEXT NOT NULL,
          author_type TEXT NOT NULL CHECK (author_type IN ('human', 'agent')),
          author_id TEXT NOT NULL,
          author_name TEXT,
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'sent', 'resolved')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          sequence INTEGER NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          client_mutation_id TEXT,
          client_mutation_fingerprint TEXT,
          resolved_at INTEGER,
          resolved_by_type TEXT CHECK (resolved_by_type IS NULL OR resolved_by_type IN ('human', 'agent')),
          resolved_by_id TEXT,
          resolved_by_name TEXT,
          reopened_at INTEGER,
          reopened_by_type TEXT CHECK (reopened_by_type IS NULL OR reopened_by_type IN ('human', 'agent')),
          reopened_by_id TEXT,
          reopened_by_name TEXT,
          UNIQUE(file_id, client_mutation_id)
        )
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_library_file_comment_threads_file_sequence
        ON library_file_comment_threads(file_id, sequence)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_library_file_comment_threads_status
        ON library_file_comment_threads(file_id, status, sequence)
      `);

      sql.exec(`
        CREATE TABLE IF NOT EXISTS library_file_comment_replies (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES library_file_comment_threads(id) ON DELETE CASCADE,
          file_id TEXT NOT NULL,
          body TEXT NOT NULL,
          author_type TEXT NOT NULL CHECK (author_type IN ('human', 'agent')),
          author_id TEXT NOT NULL,
          author_name TEXT,
          created_at INTEGER NOT NULL,
          sequence INTEGER NOT NULL,
          client_mutation_id TEXT,
          client_mutation_fingerprint TEXT,
          UNIQUE(thread_id, client_mutation_id)
        )
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_library_file_comment_replies_thread_sequence
        ON library_file_comment_replies(thread_id, sequence)
      `);

      sql.exec(`
        CREATE TABLE IF NOT EXISTS library_file_comment_status_mutations (
          thread_id TEXT NOT NULL REFERENCES library_file_comment_threads(id) ON DELETE CASCADE,
          file_id TEXT NOT NULL,
          client_mutation_id TEXT NOT NULL,
          target_status TEXT NOT NULL CHECK (target_status IN ('open', 'sent', 'resolved')),
          thread_version INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (thread_id, client_mutation_id)
        )
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_library_file_comment_status_mutations_file
        ON library_file_comment_status_mutations(file_id, created_at)
      `);
    },
  },
  {
    name: '034-policy-lifecycle-controls',
    run: (sql) => {
      // Policy lifecycle controls — give policies a shelf life and a scope so
      // one-shot workflow policies stop being injected into every session forever.
      //
      // STRICTLY ADDITIVE (rules 31 / 63): two ALTER TABLE ADD COLUMN statements, no
      // table recreation, no DROP. A Durable Object has no D1-style time-travel
      // recovery, so a drop-and-restore here would be unrecoverable.
      //
      // Do not put quoted SQL fragments in these comments: the migration safety
      // scanner extracts every quoted literal in this file — backtick, single AND
      // double — and validates each as a statement, so inline-code prose is checked
      // as if it were real SQL.
      //
      // Both defaults reproduce the pre-migration behavior exactly, so every policy
      // that already exists keeps applying unchanged:
      //   expires_at NULL     -> never expires (what every policy does today)
      //   scope 'always'      -> standing project policy
      //
      // `scope` gets no CHECK constraint, matching `category` / `source` in
      // migration 019 — SQLite cannot add a CHECK via ALTER TABLE, and the value is
      // validated at the write boundary by `validatePolicyLifecycle` in
      // packages/shared/src/constants/policies.ts.
      sql.exec('ALTER TABLE project_policies ADD COLUMN expires_at INTEGER');
      sql.exec("ALTER TABLE project_policies ADD COLUMN scope TEXT NOT NULL DEFAULT 'always'");
    },
  },
  {
    name: '035-comment-thread-activity-indexes',
    run: (sql) => {
      // Indexes for the project-wide comment inbox (GET /projects/:id/comments).
      //
      // STRICTLY ADDITIVE (rule 31): CREATE INDEX only — no table recreation, no
      // DROP, no ALTER. A Durable Object has no D1-style time-travel recovery, so
      // anything destructive here would be unrecoverable.
      //
      // Why these are needed: every index migrations 032/033 created leads with the
      // scope column, session_id or file_id. The project-wide read deliberately has
      // no such predicate — the Durable Object IS the project — and ranks by
      // updated_at, which appeared in no index at all. Verified with EXPLAIN QUERY
      // PLAN against the real schema, both reads degraded to a full table scan plus
      // a temp B-tree sort, so their cost grew with total project comment volume
      // rather than with the page size and the LIMIT bought nothing.
      //
      // Column order matters: updated_at leads because it is the ranking key, and id
      // follows so the sort has a total order and the ranking pass can be answered
      // from the index without touching the table. The status-prefixed variants
      // serve the filtered reads and let their counts run covered.
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_comment_threads_updated_at
        ON comment_threads(updated_at DESC, id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_comment_threads_status_updated_at
        ON comment_threads(status, updated_at DESC, id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_library_file_comment_threads_updated_at
        ON library_file_comment_threads(updated_at DESC, id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_library_file_comment_threads_status_updated_at
        ON library_file_comment_threads(status, updated_at DESC, id)
      `);
    },
  },
  {
    name: '036-tool-payload-archives',
    run: (sql) => {
      // Additive-only (rule 31): this table records the private R2 object that
      // owns an archived `chat_messages.tool_metadata.content` payload after the
      // payload has been removed from DO SQLite.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS tool_payload_archives (
          message_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          r2_key TEXT NOT NULL,
          content_bytes INTEGER NOT NULL,
          tool_metadata_bytes INTEGER NOT NULL,
          archived_at INTEGER NOT NULL,
          message_created_at INTEGER NOT NULL,
          message_sequence INTEGER NOT NULL,
          archive_version INTEGER NOT NULL DEFAULT 1
        )
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_tool_payload_archives_session_created
        ON tool_payload_archives(session_id, message_created_at, message_sequence, message_id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_tool_payload_archives_created
        ON tool_payload_archives(message_created_at, message_sequence, message_id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_tool_payload_archives_archived_at
        ON tool_payload_archives(archived_at)
      `);
    },
  },
  {
    name: '037-tool-payload-cleanup-attempts',
    run: (sql) => {
      // Durable per-message cleanup disposition. This prevents non-reclaimable
      // or retry-deferred candidates from being rediscovered on every
      // retention sweep while preserving the original message row and payload
      // unless archive+strip succeeds.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS tool_payload_cleanup_attempts (
          message_id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          failure_count INTEGER NOT NULL DEFAULT 0,
          next_attempt_at INTEGER,
          last_attempt_at INTEGER NOT NULL,
          last_error TEXT,
          message_created_at INTEGER NOT NULL,
          message_sequence INTEGER NOT NULL
        )
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_tool_payload_cleanup_attempts_retry
        ON tool_payload_cleanup_attempts(status, next_attempt_at, message_created_at, message_sequence, message_id)
      `);
    },
  },
  {
    name: '038-project-event-subscriptions',
    run: (sql) => {
      runProjectEventSubscriptionMigration(sql);
    },
  },
  {
    name: '039-project-event-delivery-decisions',
    run: (sql) => {
      try {
        sql.exec(
          `ALTER TABLE project_event_delivery_batches ADD COLUMN adapter_decision_json TEXT`
        );
      } catch {
        // Column already exists when migration 038 created the current draft schema.
      }
    },
  },
  {
    name: '040-project-event-pull-ack',
    run: (sql) => {
      for (const statement of [
        `ALTER TABLE project_event_delivery_batches ADD COLUMN ack_required INTEGER NOT NULL DEFAULT 0`,
        `ALTER TABLE project_event_delivery_batches ADD COLUMN delivered_at INTEGER`,
        `ALTER TABLE project_event_delivery_batches ADD COLUMN acked_at INTEGER`,
        `ALTER TABLE project_event_delivery_batches ADD COLUMN acked_by_type TEXT`,
        `ALTER TABLE project_event_delivery_batches ADD COLUMN acked_by_id TEXT`,
        `ALTER TABLE project_event_delivery_batches ADD COLUMN acked_by_name TEXT`,
      ]) {
        try {
          sql.exec(statement);
        } catch {
          // Additive compatibility: local/dev databases may already have a draft column.
        }
      }
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_event_matches_project_subscription_replay
        ON project_event_matches(project_id, subscription_id, matched_at ASC, id ASC)
      `);
    },
  },
  {
    name: '041-terminal-session-reconcile-marker',
    run: (sql) => {
      sql.exec('ALTER TABLE chat_sessions ADD COLUMN terminal_reconcile_deferred_until INTEGER');
      sql.exec('ALTER TABLE chat_sessions ADD COLUMN terminal_reconcile_defer_reason TEXT');
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_chat_sessions_terminal_reconcile
        ON chat_sessions(status, terminal_reconcile_deferred_until, updated_at, id)
      `);
    },
  },
  {
    name: '042-chat-search-materialization-state',
    run: (sql) => {
      for (const statement of [
        `ALTER TABLE chat_sessions ADD COLUMN search_index_state TEXT`,
        `ALTER TABLE chat_sessions ADD COLUMN search_index_updated_at INTEGER`,
        `ALTER TABLE chat_sessions ADD COLUMN search_index_degradation_reason TEXT`,
      ]) {
        try {
          sql.exec(statement);
        } catch {
          // Additive compatibility: a partially migrated object may already have the column.
        }
      }
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_chat_sessions_search_index_state
        ON chat_sessions(search_index_state, updated_at, id)
      `);
    },
  },
  {
    name: '043-project-data-terminal-archive-bridge',
    run: (sql) => {
      for (const statement of [
        `ALTER TABLE chat_sessions ADD COLUMN archive_last_message_at INTEGER`,
        `ALTER TABLE chat_sessions ADD COLUMN archive_owner_name TEXT`,
        `ALTER TABLE chat_sessions ADD COLUMN archive_generation INTEGER`,
        `ALTER TABLE chat_sessions ADD COLUMN archive_migration_id TEXT`,
        `ALTER TABLE chat_sessions ADD COLUMN archive_state TEXT`,
      ]) {
        try {
          sql.exec(statement);
        } catch {
          // Additive compatibility: a partially migrated object may already have the column.
        }
      }

      sql.exec(`
        CREATE TABLE IF NOT EXISTS project_data_archive_source_intents (
          session_id TEXT PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL,
          migration_id TEXT NOT NULL,
          source_owner_name TEXT NOT NULL,
          target_owner_name TEXT NOT NULL,
          target_generation INTEGER NOT NULL CHECK (target_generation > 0),
          source_intent_token TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN (
            'intent_prepared',
            'target_prepared',
            'copying',
            'target_sealed',
            'recovery_manifest_persisted',
            'source_deleted',
            'rehome_exported'
          )),
          terminal_version_sha256 TEXT NOT NULL,
          target_aggregate_sha256 TEXT,
          recovery_manifest_key TEXT,
          last_message_at INTEGER,
          message_count INTEGER NOT NULL DEFAULT 0,
          prepared_at INTEGER NOT NULL,
          target_sealed_at INTEGER,
          recovery_manifest_persisted_at INTEGER,
          source_deleted_at INTEGER,
          source_database_size_before INTEGER,
          source_database_size_after INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      sql.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_project_data_archive_source_migration
        ON project_data_archive_source_intents(project_id, migration_id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_data_archive_source_state
        ON project_data_archive_source_intents(state, updated_at)
      `);

      sql.exec(`
        CREATE TABLE IF NOT EXISTS project_data_archive_target_sessions (
          session_id TEXT PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL,
          migration_id TEXT NOT NULL,
          owner_name TEXT NOT NULL,
          generation INTEGER NOT NULL CHECK (generation > 0),
          source_owner_name TEXT NOT NULL,
          source_intent_token TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN (
            'prepared',
            'copying',
            'sealed',
            'published',
            'rehome_exported'
          )),
          terminal_version_sha256 TEXT NOT NULL,
          aggregate_sha256 TEXT,
          expected_message_count INTEGER NOT NULL DEFAULT 0,
          received_message_count INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          sealed_at INTEGER
        )
      `);
      sql.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_project_data_archive_target_owner
        ON project_data_archive_target_sessions(project_id, owner_name, generation, session_id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_data_archive_target_state
        ON project_data_archive_target_sessions(state, updated_at)
      `);

      sql.exec(`
        CREATE TABLE IF NOT EXISTS project_data_archive_target_chunks (
          chunk_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL,
          migration_id TEXT NOT NULL,
          owner_name TEXT NOT NULL,
          generation INTEGER NOT NULL CHECK (generation > 0),
          table_name TEXT NOT NULL CHECK (table_name IN (
            'chat_messages',
            'chat_messages_grouped',
            'tool_payload_archives'
          )),
          ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
          row_count INTEGER NOT NULL CHECK (row_count >= 0),
          byte_count INTEGER NOT NULL CHECK (byte_count >= 0),
          sha256 TEXT NOT NULL,
          committed_at INTEGER NOT NULL,
          UNIQUE(session_id, table_name, ordinal)
        )
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_data_archive_target_chunks_session
        ON project_data_archive_target_chunks(session_id, table_name, ordinal)
      `);
    },
  },
  {
    name: '044-tool-payload-archive-verification-proof',
    run: (sql) => {
      const columns = [
        [
          'archive_body_bytes',
          'ALTER TABLE tool_payload_archives ADD COLUMN archive_body_bytes INTEGER',
        ],
        [
          'archive_body_sha256',
          'ALTER TABLE tool_payload_archives ADD COLUMN archive_body_sha256 TEXT',
        ],
        [
          'root_object_bytes',
          'ALTER TABLE tool_payload_archives ADD COLUMN root_object_bytes INTEGER',
        ],
        [
          'root_object_sha256',
          'ALTER TABLE tool_payload_archives ADD COLUMN root_object_sha256 TEXT',
        ],
        [
          'verified_object_count',
          'ALTER TABLE tool_payload_archives ADD COLUMN verified_object_count INTEGER',
        ],
        [
          'source_tool_metadata_sha256',
          'ALTER TABLE tool_payload_archives ADD COLUMN source_tool_metadata_sha256 TEXT',
        ],
      ] as const;
      for (const [column, statement] of columns) {
        try {
          sql.exec(statement);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!new RegExp(String.raw`duplicate column name:\s*${column}`, 'i').test(message))
            throw error;
        }
      }
      // SQLite resolves every selected identifier before executing the query, so
      // this static zero-row projection fails the migration if any proof column
      // is absent without interpolating identifiers into SQL.
      sql.exec(`
        SELECT
          archive_body_bytes,
          archive_body_sha256,
          root_object_bytes,
          root_object_sha256,
          verified_object_count,
          source_tool_metadata_sha256
        FROM tool_payload_archives
        LIMIT 0
      `);
    },
  },
  {
    name: '045-project-data-compact-archive',
    run: (sql) => {
      const columns = sql.exec('PRAGMA table_info(project_data_archive_target_sessions)').toArray();
      if (!columns.some((column) => column.name === 'storage_format')) {
        sql.exec(
          "ALTER TABLE project_data_archive_target_sessions ADD COLUMN storage_format TEXT NOT NULL DEFAULT 'sqlite-v1'"
        );
      }
      sql.exec(`CREATE TABLE IF NOT EXISTS project_data_archive_raw_chunks (
        session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,
        r2_key TEXT NOT NULL,
        compressed_bytes INTEGER NOT NULL,
        body_bytes INTEGER NOT NULL,
        body_sha256 TEXT NOT NULL,
        first_created_at INTEGER,
        last_created_at INTEGER,
        role_counts_json TEXT NOT NULL,
        row_ids_json TEXT NOT NULL,
        PRIMARY KEY (session_id, ordinal)
      )`);
      sql.exec(`CREATE INDEX IF NOT EXISTS idx_archive_raw_chunk_time
        ON project_data_archive_raw_chunks(session_id, first_created_at, last_created_at)`);
    },
  },
  {
    name: '046-prompt-delivery-submit-phase',
    run: (sql) => {
      const columns = sql.exec('PRAGMA table_info(session_inbox)').toArray();
      if (!columns.some((column) => column.name === 'prompt_delivery_phase')) {
        // Existing claims remain NULL: they may have sent a prompt before this
        // checkpoint existed, so deployment must not turn them into safe retries.
        sql.exec('ALTER TABLE session_inbox ADD COLUMN prompt_delivery_phase TEXT');
      }
    },
  },
  {
    name: '047-project-event-wake-delivery',
    run: (sql) => {
      const additiveColumns = [
        [
          'project_event_subscriptions',
          'owner_version',
          'ALTER TABLE project_event_subscriptions ADD COLUMN owner_version INTEGER NOT NULL DEFAULT 1',
        ],
        [
          'project_event_subscriptions',
          'owner_project_id',
          'ALTER TABLE project_event_subscriptions ADD COLUMN owner_project_id TEXT',
        ],
        [
          'project_event_subscriptions',
          'owner_chat_session_id',
          'ALTER TABLE project_event_subscriptions ADD COLUMN owner_chat_session_id TEXT',
        ],
        [
          'project_event_subscriptions',
          'owner_task_id',
          'ALTER TABLE project_event_subscriptions ADD COLUMN owner_task_id TEXT',
        ],
        [
          'project_event_subscriptions',
          'owner_runtime_id',
          'ALTER TABLE project_event_subscriptions ADD COLUMN owner_runtime_id TEXT',
        ],
        [
          'project_event_subscriptions',
          'recovery_lineage_json',
          'ALTER TABLE project_event_subscriptions ADD COLUMN recovery_lineage_json TEXT',
        ],
        [
          'project_event_subscriptions',
          'prompt_delivery_count',
          'ALTER TABLE project_event_subscriptions ADD COLUMN prompt_delivery_count INTEGER NOT NULL DEFAULT 0',
        ],
        [
          'project_event_subscriptions',
          'prompt_delivery_last_at',
          'ALTER TABLE project_event_subscriptions ADD COLUMN prompt_delivery_last_at INTEGER',
        ],
        [
          'project_event_subscriptions',
          'delivery_cooldown_until',
          'ALTER TABLE project_event_subscriptions ADD COLUMN delivery_cooldown_until INTEGER',
        ],
        [
          'project_event_subscriptions',
          'delivery_lifetime_expires_at',
          'ALTER TABLE project_event_subscriptions ADD COLUMN delivery_lifetime_expires_at INTEGER',
        ],
        [
          'project_event_delivery_batches',
          'delivery_channel',
          "ALTER TABLE project_event_delivery_batches ADD COLUMN delivery_channel TEXT NOT NULL DEFAULT 'pull'",
        ],
        [
          'project_event_delivery_batches',
          'delivered_via',
          'ALTER TABLE project_event_delivery_batches ADD COLUMN delivered_via TEXT',
        ],
        [
          'project_event_delivery_batches',
          'delivery_expires_at',
          'ALTER TABLE project_event_delivery_batches ADD COLUMN delivery_expires_at INTEGER',
        ],
        [
          'project_event_delivery_batches',
          'readable_until',
          'ALTER TABLE project_event_delivery_batches ADD COLUMN readable_until INTEGER',
        ],
        [
          'project_event_delivery_attempts',
          'transport_state',
          'ALTER TABLE project_event_delivery_attempts ADD COLUMN transport_state TEXT',
        ],
      ] as const;

      for (const [, column, statement] of additiveColumns) {
        try {
          sql.exec(statement);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!new RegExp(String.raw`duplicate column name:\s*${column}`, 'i').test(message))
            throw error;
        }
      }
      // Static projections verify every added column, following migration 044.
      sql.exec(`SELECT owner_version, owner_project_id, owner_chat_session_id,
        owner_task_id, owner_runtime_id, recovery_lineage_json, prompt_delivery_count,
        prompt_delivery_last_at, delivery_cooldown_until, delivery_lifetime_expires_at
        FROM project_event_subscriptions LIMIT 0`);
      sql.exec(`SELECT delivery_channel, delivered_via, delivery_expires_at, readable_until
        FROM project_event_delivery_batches LIMIT 0`);
      sql.exec('SELECT transport_state FROM project_event_delivery_attempts LIMIT 0');

      sql.exec(`
        CREATE TABLE IF NOT EXISTS project_event_wake_scheduler_state (
          project_id TEXT PRIMARY KEY,
          next_attempt_at INTEGER,
          next_retention_at INTEGER,
          materialization_failures INTEGER NOT NULL DEFAULT 0,
          retention_failures INTEGER NOT NULL DEFAULT 0,
          last_materialization_error_code TEXT,
          last_retention_error_code TEXT,
          last_materialization_failed_at INTEGER,
          last_retention_failed_at INTEGER,
          last_materialization_succeeded_at INTEGER,
          last_retention_succeeded_at INTEGER,
          updated_at INTEGER NOT NULL
        )
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_event_matches_project_batch
        ON project_event_matches(project_id, batch_id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_event_matches_materialization
        ON project_event_matches(project_id, state, matched_at, subscription_id, id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_event_batches_prompt_target
        ON project_event_delivery_batches(project_id, delivery_channel, target_session_id, state, updated_at, id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_event_batches_readable
        ON project_event_delivery_batches(project_id, id, readable_until)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_event_attempts_transport
        ON project_event_delivery_attempts(project_id, batch_id, transport_state, attempt_number)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_event_wake_scheduler_retention
        ON project_event_wake_scheduler_state(next_retention_at, project_id)
      `);
    },
  },
  {
    name: '048-project-event-wake-retention-indexes',
    run: (sql) => {
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_event_subscriptions_wake_candidates
        ON project_event_subscriptions(
          project_id,
          lifecycle_state,
          requested_delivery,
          resolved_delivery,
          target_session_id,
          last_matched_at,
          id
        )
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_event_subscriptions_wake_expiry
        ON project_event_subscriptions(project_id, lifecycle_state, expires_at, id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_event_matches_subscription_due
        ON project_event_matches(project_id, subscription_id, state, batch_id, matched_at, id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_event_matches_event_retention
        ON project_event_matches(project_id, event_id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_event_matches_orphan_retention
        ON project_event_matches(project_id, state, batch_id, matched_at, id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_event_attempts_retention
        ON project_event_delivery_attempts(project_id, state, created_at, id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_event_attempts_synthetic_retention
        ON project_event_delivery_attempts(project_id, attempt_number, state, transport_state, created_at, id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_event_batches_retention
        ON project_event_delivery_batches(project_id, state, updated_at, id)
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_event_scheduler_attempt
        ON project_event_wake_scheduler_state(next_attempt_at, project_id)
      `);
    },
  },
  {
    name: '049-project-event-server-derived-audience',
    run: (sql) => {
      const additiveColumns = [
        [
          'audience_scope',
          "ALTER TABLE project_events ADD COLUMN audience_scope TEXT NOT NULL DEFAULT 'project' CHECK (audience_scope IN ('project', 'user'))",
        ],
        ['audience_project_id', 'ALTER TABLE project_events ADD COLUMN audience_project_id TEXT'],
        ['audience_user_id', 'ALTER TABLE project_events ADD COLUMN audience_user_id TEXT'],
      ] as const;
      for (const [column, statement] of additiveColumns) {
        try {
          sql.exec(statement);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!new RegExp(String.raw`duplicate column name:\s*${column}`, 'i').test(message))
            throw error;
        }
      }
      sql.exec(
        'SELECT audience_scope, audience_project_id, audience_user_id FROM project_events LIMIT 0'
      );
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_events_audience
        ON project_events(project_id, audience_scope, audience_user_id, received_at DESC, id)
      `);
    },
  },
  {
    name: '050-project-event-channel-member-surfaces',
    run: (sql) => {
      sql.exec(`CREATE TABLE IF NOT EXISTS project_event_channels (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        lifetime_count INTEGER NOT NULL DEFAULT 0,
        last_published_at INTEGER NOT NULL,
        UNIQUE(project_id, name)
      )`);
      sql.exec(`CREATE INDEX IF NOT EXISTS idx_project_event_channels_empty
        ON project_event_channels(project_id, last_published_at, id)`);
      sql.exec(`ALTER TABLE project_events ADD COLUMN channel_id TEXT`);
      sql.exec(`ALTER TABLE project_events ADD COLUMN channel_sequence INTEGER`);
      sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_project_events_channel_sequence
        ON project_events(channel_id, channel_sequence) WHERE channel_id IS NOT NULL`);
      sql.exec(`CREATE TABLE IF NOT EXISTS project_event_channel_publish_rate (
        project_id TEXT PRIMARY KEY,
        window_started_at INTEGER NOT NULL,
        publish_count INTEGER NOT NULL,
        catalog_after_time INTEGER NOT NULL DEFAULT 0,
        catalog_after_id TEXT NOT NULL DEFAULT ''
      )`);
      sql.exec(`ALTER TABLE project_event_subscriptions ADD COLUMN channel_id TEXT`);
      sql.exec(`ALTER TABLE project_event_subscriptions ADD COLUMN channel_after_sequence INTEGER`);
      sql.exec(`ALTER TABLE project_event_subscriptions ADD COLUMN channel_watermark INTEGER`);
      sql.exec(
        `ALTER TABLE project_event_subscriptions ADD COLUMN channel_catchup_expires_at INTEGER`
      );
      sql.exec(`ALTER TABLE project_event_subscriptions ADD COLUMN channel_start_fingerprint TEXT`);
      sql.exec(`CREATE INDEX IF NOT EXISTS idx_project_event_channel_catchup_live
        ON project_event_subscriptions(channel_id, channel_catchup_expires_at)
        WHERE lifecycle_state = 'active' AND channel_after_sequence < channel_watermark`);
      sql.exec(`CREATE INDEX IF NOT EXISTS idx_project_event_subscriptions_member_session_state
        ON project_event_subscriptions(project_id, target_session_id, lifecycle_state, updated_at DESC, id)`);
      sql.exec(`CREATE INDEX IF NOT EXISTS idx_project_event_subscriptions_member_session
        ON project_event_subscriptions(project_id, target_session_id, updated_at DESC, id)`);
      sql.exec(`CREATE INDEX IF NOT EXISTS idx_project_event_subscriptions_member_recent
        ON project_event_subscriptions(project_id, updated_at DESC, id)`);
    },
  },
  { name: '051-project-schedules-standing-watches', run: migrateProjectSchedules },
  {
    name: '052-project-event-wake-due-index',
    run: (sql) => {
      try {
        sql.exec(`ALTER TABLE project_event_subscriptions ADD COLUMN wake_due_at INTEGER`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/duplicate column name:\s*wake_due_at/i.test(message)) throw error;
      }
      sql.exec(`SELECT wake_due_at FROM project_event_subscriptions LIMIT 0`);
      sql.exec(`
        UPDATE project_event_subscriptions
           SET wake_due_at = (
             SELECT MIN(m.matched_at)
               FROM project_event_matches m
              WHERE m.project_id = project_event_subscriptions.project_id
                AND m.subscription_id = project_event_subscriptions.id
                AND m.state = 'matched'
                AND m.batch_id IS NULL
           )
         WHERE contract_version >= 2
           AND owner_version >= 2
           AND lifecycle_state = 'active'
           AND requested_delivery = 'existing_session_prompt'
           AND resolved_delivery = 'queued_for_prompt_delivery'
           AND wake_due_at IS NULL
      `);
      sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_project_event_subscriptions_wake_due
        ON project_event_subscriptions(
          project_id,
          lifecycle_state,
          requested_delivery,
          resolved_delivery,
          wake_due_at,
          delivery_cooldown_until,
          id
        )
      `);
    },
  },
  {
    name: '053-project-event-retention-lifecycle-index',
    run: (sql) => {
      sql.exec(`CREATE INDEX IF NOT EXISTS idx_project_event_subscriptions_wake_due_order
        ON project_event_subscriptions(project_id, lifecycle_state, requested_delivery,
          resolved_delivery, wake_due_at, id)`);
      sql.exec(`CREATE INDEX IF NOT EXISTS idx_project_event_matches_orphan_lifecycle
        ON project_event_matches(project_id, state, lifecycle_checked_at, id)
        WHERE batch_id IS NOT NULL`);
    },
  },
  {
    name: '054-project-event-credential-window-index',
    run: (sql) => {
      sql.exec(`CREATE INDEX IF NOT EXISTS idx_project_events_credential_window
        ON project_events(project_id, source, subject_type, subject_id,
          json_extract(metadata_json, '$.windowType'),
          json_extract(metadata_json, '$.observedAt') DESC, id DESC)
        WHERE state = 'recorded'`);
    },
  },
  {
    name: '055-mailbox-active-capacity-index',
    run: (sql) => {
      sql.exec(`CREATE INDEX IF NOT EXISTS idx_session_inbox_active_capacity
        ON session_inbox(id)
        WHERE delivery_state NOT IN ('acked', 'failed', 'ambiguous', 'expired')`);
    },
  },
  {
    name: '056-project-event-orphan-retention-cursor',
    run: (sql) => {
      for (const [column, statement] of [
        [
          'orphan_scan_lifecycle_at',
          'ALTER TABLE project_event_wake_scheduler_state ADD COLUMN orphan_scan_lifecycle_at INTEGER',
        ],
        [
          'orphan_scan_match_id',
          'ALTER TABLE project_event_wake_scheduler_state ADD COLUMN orphan_scan_match_id TEXT',
        ],
      ] as const) {
        try {
          sql.exec(statement);
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !error.message.toLowerCase().includes(`duplicate column name: ${column}`)
          )
            throw error;
        }
      }
      sql.exec(`SELECT orphan_scan_lifecycle_at, orphan_scan_match_id
        FROM project_event_wake_scheduler_state LIMIT 0`);
    },
  },
  {
    // Incremental search materialization. `materialized_at` is a wall-clock stamp
    // of when the last pass ran, which cannot say WHICH tokens that pass covered —
    // so re-materializing a woken session had to rebuild from token zero, and the
    // boolean `materialized_at IS NOT NULL` gate suppressed the rebuild entirely.
    // These columns record the exact last token folded into chat_messages_grouped,
    // so each pass reads only what arrived since. Additive only (rule 31).
    name: '057-chat-search-incremental-watermark',
    run: (sql) => {
      for (const [column, statement] of [
        [
          'materialized_through_created_at',
          'ALTER TABLE chat_sessions ADD COLUMN materialized_through_created_at INTEGER',
        ],
        [
          'materialized_through_sequence',
          'ALTER TABLE chat_sessions ADD COLUMN materialized_through_sequence INTEGER',
        ],
      ] as const) {
        try {
          sql.exec(statement);
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !error.message.toLowerCase().includes(`duplicate column name: ${column}`)
          )
            throw error;
        }
      }
      sql.exec(`SELECT materialized_through_created_at, materialized_through_sequence
        FROM chat_sessions LIMIT 0`);
    },
  },
  {
    // Archive copy receipts carry the exact source continuation that produced an
    // immutable ordinal. Search coverage is separate derived evidence: transcript
    // hashes stay byte-compatible with r2-gzip-v1 while incomplete/pruned indexes
    // can be repaired and verified independently before source deletion.
    name: '058-archive-copy-receipts-and-search-coverage',
    run: (sql) => {
      for (const [column, statement] of [
        [
          'source_cursor',
          'ALTER TABLE project_data_archive_target_chunks ADD COLUMN source_cursor TEXT',
        ],
        [
          'source_has_more',
          'ALTER TABLE project_data_archive_target_chunks ADD COLUMN source_has_more INTEGER CHECK (source_has_more IS NULL OR source_has_more IN (0, 1))',
        ],
      ] as const) {
        try {
          sql.exec(statement);
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !error.message.toLowerCase().includes(`duplicate column name: ${column}`)
          )
            throw error;
        }
      }
      for (const [column, statement] of [
        [
          'search_index_version',
          'ALTER TABLE project_data_archive_target_sessions ADD COLUMN search_index_version INTEGER',
        ],
        [
          'search_index_state',
          'ALTER TABLE project_data_archive_target_sessions ADD COLUMN search_index_state TEXT',
        ],
        [
          'search_index_message_count',
          'ALTER TABLE project_data_archive_target_sessions ADD COLUMN search_index_message_count INTEGER',
        ],
        [
          'search_index_document_count',
          'ALTER TABLE project_data_archive_target_sessions ADD COLUMN search_index_document_count INTEGER',
        ],
        [
          'search_index_sha256',
          'ALTER TABLE project_data_archive_target_sessions ADD COLUMN search_index_sha256 TEXT',
        ],
        [
          'search_indexed_at',
          'ALTER TABLE project_data_archive_target_sessions ADD COLUMN search_indexed_at INTEGER',
        ],
        [
          'search_repair_next_ordinal',
          'ALTER TABLE project_data_archive_target_sessions ADD COLUMN search_repair_next_ordinal INTEGER',
        ],
        [
          'search_repair_pending_json',
          'ALTER TABLE project_data_archive_target_sessions ADD COLUMN search_repair_pending_json TEXT',
        ],
        [
          'search_repair_message_count',
          'ALTER TABLE project_data_archive_target_sessions ADD COLUMN search_repair_message_count INTEGER',
        ],
        [
          'search_repair_phase',
          'ALTER TABLE project_data_archive_target_sessions ADD COLUMN search_repair_phase TEXT',
        ],
        [
          'search_repair_raw_cursor',
          'ALTER TABLE project_data_archive_target_sessions ADD COLUMN search_repair_raw_cursor TEXT',
        ],
        [
          'search_repair_grouped_cursor',
          'ALTER TABLE project_data_archive_target_sessions ADD COLUMN search_repair_grouped_cursor TEXT',
        ],
        [
          'search_repair_projection_sha256',
          'ALTER TABLE project_data_archive_target_sessions ADD COLUMN search_repair_projection_sha256 TEXT',
        ],
        [
          'search_repair_document_count',
          'ALTER TABLE project_data_archive_target_sessions ADD COLUMN search_repair_document_count INTEGER',
        ],
      ] as const) {
        try {
          sql.exec(statement);
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !error.message.toLowerCase().includes(`duplicate column name: ${column}`)
          )
            throw error;
        }
      }
      sql.exec(`SELECT source_cursor, source_has_more
        FROM project_data_archive_target_chunks LIMIT 0`);
      sql.exec(`SELECT search_index_version, search_index_state,
          search_index_message_count, search_index_document_count,
          search_index_sha256, search_indexed_at, search_repair_next_ordinal,
          search_repair_pending_json, search_repair_message_count, search_repair_phase,
          search_repair_raw_cursor, search_repair_grouped_cursor,
          search_repair_projection_sha256, search_repair_document_count
        FROM project_data_archive_target_sessions LIMIT 0`);
      sql.exec(`CREATE TABLE IF NOT EXISTS project_data_archive_search_documents (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        projection_id TEXT NOT NULL UNIQUE,
        document_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`);
      sql.exec(`CREATE INDEX IF NOT EXISTS idx_project_data_archive_search_documents_session
        ON project_data_archive_search_documents(session_id, created_at DESC, projection_id DESC)`);
      sql.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS project_data_archive_search_documents_fts
        USING fts5(content, content='project_data_archive_search_documents', content_rowid='rowid')`);
    },
  },
  {
    // The staging-only first version of this migration also created
    // `idx_workspace_activity_next_idle_check`. No query can use it (the sweep filters on a
    // computed next-check time), so it was dropped before release; objects that ran that version
    // keep the unused index, so the index name may not be reused.
    name: '060-workspace-idle-backoff',
    run: (sql) => {
      sql.exec(
        `ALTER TABLE workspace_activity
         ADD COLUMN idle_check_retry_count INTEGER NOT NULL DEFAULT 0`
      );
      sql.exec(`ALTER TABLE workspace_activity ADD COLUMN next_idle_check_at INTEGER`);
    },
  },
  {
    name: '061-session-wake-readiness',
    run: (sql) => {
      sql.exec(`CREATE TABLE session_wake_readiness (
        session_id TEXT PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE CASCADE,
        fence TEXT NOT NULL,
        ready_at INTEGER NOT NULL
      )`);
      sql.exec('ALTER TABLE session_inbox ADD COLUMN wake_ready_attempt_id TEXT');
    },
  },
  {
    name: '062-prompt-delivery-target-backoff',
    run(sql) {
      sql.exec(`CREATE TABLE prompt_delivery_target_backoff (
        target_session_id TEXT PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE CASCADE,
        busy_attempts INTEGER NOT NULL,
        next_attempt_at INTEGER NOT NULL,
        message_priority INTEGER NOT NULL
      )`);
      // Partial indexes exclude retained delivery history. The head lookup uses
      // SQLite's implicit rowid suffix for stable FIFO ties without sorting.
      sql.exec(`CREATE INDEX idx_inbox_active_target_head ON session_inbox (
        target_session_id, (delivery_state = 'delivering') DESC,
        (CASE message_class WHEN 'shutdown_with_final_prompt' THEN 5
          WHEN 'preempt_and_replan' THEN 4 WHEN 'interrupt' THEN 3
          WHEN 'deliver' THEN 2 WHEN 'notify' THEN 1 ELSE 0 END) DESC,
        created_at
      ) WHERE delivery_state IN ('queued', 'retry_wait', 'delivering')`);
      sql.exec(`CREATE INDEX idx_inbox_pending_due ON session_inbox (
        COALESCE(next_attempt_at, created_at)
      ) WHERE delivery_state IN ('queued', 'retry_wait')`);
      sql.exec(`CREATE INDEX idx_inbox_active_expiry ON session_inbox (expires_at)
        WHERE delivery_state IN ('queued', 'retry_wait', 'delivering')
          AND expires_at IS NOT NULL`);
      sql.exec(`CREATE INDEX idx_inbox_pending_attempts ON session_inbox (delivery_attempts)
        WHERE delivery_state IN ('queued', 'retry_wait')`);
    },
  },
  {
    // The wake materializer used to copy an open wake's ~24 h expiry into the cooldown of every
    // other wake subscription on the same chat, and nothing released it (idea
    // 01M4E7F6JN191Q4B7H3KRB3N7H). Current writers only set short cooldowns, so clearing every
    // active wake cooldown once releases those holds; a live 30 s cooldown is merely shortened.
    // The same hold also pushed wake_due_at out, so it is recomputed from unbatched matches.
    name: '063-release-event-wake-target-holds',
    run(sql) {
      sql.exec(`
        UPDATE project_event_subscriptions
           SET delivery_cooldown_until = NULL,
               wake_due_at = (
                 SELECT MIN(m.matched_at)
                   FROM project_event_matches m
                  WHERE m.project_id = project_event_subscriptions.project_id
                    AND m.subscription_id = project_event_subscriptions.id
                    AND m.state = 'matched'
                    AND m.batch_id IS NULL
               )
         WHERE lifecycle_state = 'active'
           AND delivery_cooldown_until IS NOT NULL
           AND requested_delivery IN ('existing_session_prompt', 'runtime_interrupt')
           AND resolved_delivery = 'queued_for_prompt_delivery'
      `);
    },
  },
  {
    // Shared session access (idea 01M59MYE4GY91BWTE8TZF1ZB5D). A grant gives one active
    // project member owner-equivalent control of ONE chat session until it is revoked.
    // Revoked rows are kept for audit; the partial unique index allows one active grant per
    // (session, grantee) while preserving history. `parent_grant_id` records which grant
    // authorized the granter (NULL when the session owner granted directly), so revoking a
    // grant can also revoke the grants that person issued. Child of `chat_sessions` because a
    // grant is meaningless without its session.
    //
    // Comment mentions are additive JSON columns on the existing message-comment tables:
    // they are rendered with their thread and never used as a scope predicate (rule 63).
    name: '064-session-access-grants-and-comment-mentions',
    run(sql) {
      sql.exec(`CREATE TABLE chat_session_access_grants (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
        grantee_user_id TEXT NOT NULL,
        granted_by_user_id TEXT NOT NULL,
        parent_grant_id TEXT,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER,
        revoked_by_user_id TEXT,
        revoke_reason TEXT CHECK (revoke_reason IS NULL OR revoke_reason IN
          ('revoked', 'left', 'cascade', 'member_removed', 'owner_removed'))
      )`);
      sql.exec(`CREATE UNIQUE INDEX idx_session_access_grants_active
        ON chat_session_access_grants(session_id, grantee_user_id)
        WHERE revoked_at IS NULL`);
      sql.exec(`CREATE INDEX idx_session_access_grants_grantee_active
        ON chat_session_access_grants(grantee_user_id)
        WHERE revoked_at IS NULL`);
      sql.exec(`CREATE INDEX idx_session_access_grants_parent_active
        ON chat_session_access_grants(parent_grant_id)
        WHERE revoked_at IS NULL AND parent_grant_id IS NOT NULL`);
      sql.exec('ALTER TABLE comment_threads ADD COLUMN mentions_json TEXT');
      sql.exec('ALTER TABLE comment_replies ADD COLUMN mentions_json TEXT');
    },
  },
  {
    // Session access grants expire (5/10/30/60 minutes, idea 01M59MYE4GY91BWTE8TZF1ZB5D).
    // Additive only. A grant is active while `revoked_at IS NULL AND expires_at > now`, so
    // expiry needs no write and never widens the `revoke_reason` CHECK. `expiry_handled_at`
    // records that the expiry sweep has cancelled that grantee's undelivered prompts and told
    // open clients; it is cleanup bookkeeping, never part of the authorization check.
    //
    // Existing rows: grants from before this migration have `expires_at IS NULL`, which the
    // active predicate treats as expired (fail closed). They exist only on staging, where the
    // feature was tested before release; the expiry sweep handles them once, and the owner can
    // share again with a duration.
    name: '065-session-access-grant-expiry',
    run(sql) {
      sql.exec('ALTER TABLE chat_session_access_grants ADD COLUMN expires_at INTEGER');
      sql.exec('ALTER TABLE chat_session_access_grants ADD COLUMN duration_minutes INTEGER');
      sql.exec('ALTER TABLE chat_session_access_grants ADD COLUMN expiry_handled_at INTEGER');
      sql.exec(`CREATE INDEX idx_session_access_grants_expiry_due
        ON chat_session_access_grants(expires_at)
        WHERE revoked_at IS NULL AND expiry_handled_at IS NULL`);
    },
  },
  {
    // A scheduled message a teammate created in a chat shared with them records the grant it
    // was made under (idea 01M59MYE4GY91BWTE8TZF1ZB5D). It fires only while that grant is still
    // active; the owner's own schedules leave it NULL.
    //
    // Existing rows keep NULL. That never removes an owner's schedule, which needs no grant. It
    // stops a schedule someone made in another member's chat before this check existed, which is
    // the gap this closes: it fails when it comes due.
    name: '066-schedule-shared-access-grant',
    run(sql) {
      sql.exec('ALTER TABLE project_schedules ADD COLUMN shared_access_grant_id TEXT');
    },
  },
  { name: '067-resource-links', run: migrateResourceLinks },
  {
    name: '068-idea-updates',
    run(sql) {
      sql.exec(`CREATE TABLE idea_updates (
        id TEXT PRIMARY KEY,
        idea_id TEXT NOT NULL,
        author_kind TEXT NOT NULL CHECK (author_kind IN ('user', 'agent')),
        author_user_id TEXT,
        author_name TEXT,
        session_id TEXT,
        session_topic TEXT,
        body TEXT NOT NULL,
        quote TEXT,
        created_at TEXT NOT NULL,
        edited_at TEXT,
        deleted_at TEXT
      )`);
      sql.exec(
        'CREATE INDEX idx_idea_updates_idea_created ON idea_updates(idea_id, created_at DESC, id DESC)'
      );
      sql.exec(
        "CREATE INDEX idx_idea_updates_agent_interval ON idea_updates(session_id, idea_id, created_at DESC) WHERE author_kind = 'agent'"
      );
    },
  },
  {
    // Agent-chosen wake spacing for one subscription (minWakeIntervalSeconds on
    // follow_event_channel / create_project_event_subscription). NULL keeps the platform
    // cooldown, so every existing subscription is unchanged.
    name: '069-project-event-subscription-min-wake-interval',
    run(sql) {
      sql.exec('ALTER TABLE project_event_subscriptions ADD COLUMN min_wake_interval_ms INTEGER');
    },
  },
  {
    // The session summary sync re-sends chats whose attention markers were created or resolved
    // since its last run (`project-data/session-summary-sync.ts`). Markers are kept after they
    // resolve, so without these each sync would scan every marker the project ever had.
    name: '070-attention-marker-change-indexes',
    run(sql) {
      sql.exec(
        'CREATE INDEX IF NOT EXISTS idx_attention_created_at ON session_attention_markers(created_at)'
      );
      sql.exec(
        'CREATE INDEX IF NOT EXISTS idx_attention_resolved_at ON session_attention_markers(resolved_at) WHERE resolved_at IS NOT NULL'
      );
    },
  },
  {
    // `session_state.activity_at` is a last-REPORT clock: the VM agent re-reports `prompting`
    // every minute while a turn is open, so it never ages. `work_at` moves only on real work
    // (an activity edge, a new turn, harness progress, a persisted message) and is what
    // idleness reads (`session-work-clock.ts`). On an existing row the first report after
    // this migration is a work edge and the clock holds from there; a row that never
    // reports again falls back to `prompt_started_at`.
    // `reported_prompt_started_at` is the VM's own turn start, kept apart from
    // `prompt_started_at` (which `markPromptAccepted` sets to the accept time), so a
    // same-turn re-report can be recognised.
    name: '071-session-state-work-clock',
    run(sql) {
      // Add only the missing columns and let any other failure throw, so the migration
      // run rolls back instead of recording 071 without its columns.
      const existing = new Set(
        sql
          .exec('PRAGMA table_info(session_state)')
          .toArray()
          .map((column) => column.name)
      );
      if (!existing.has('work_at')) {
        sql.exec('ALTER TABLE session_state ADD COLUMN work_at INTEGER');
      }
      if (!existing.has('reported_prompt_started_at')) {
        sql.exec('ALTER TABLE session_state ADD COLUMN reported_prompt_started_at INTEGER');
      }
    },
  },
  {
    // Live steering (idea 01M2EPH9WGDYFDQBZCP9QY1FDE). `delivery_intent` is the sender's
    // queue/steer choice and selects the claim lane; `steer_outcome` and `steer_reason`
    // record whether a steer reached the running turn or fell back to the queue.
    // Additive only: existing rows read as `queue` with no steer outcome.
    name: '072-prompt-delivery-intent',
    run(sql) {
      const existing = new Set(
        sql
          .exec('PRAGMA table_info(session_inbox)')
          .toArray()
          .map((column) => column.name)
      );
      if (!existing.has('delivery_intent')) {
        sql.exec(
          "ALTER TABLE session_inbox ADD COLUMN delivery_intent TEXT NOT NULL DEFAULT 'queue'"
        );
      }
      if (!existing.has('steer_outcome')) {
        sql.exec('ALTER TABLE session_inbox ADD COLUMN steer_outcome TEXT');
      }
      if (!existing.has('steer_reason')) {
        sql.exec('ALTER TABLE session_inbox ADD COLUMN steer_reason TEXT');
      }
    },
  },
  {
    // One set of comment tables for every anchor kind, with the legacy message and
    // library-file rows copied in (ids preserved) and a logged parity check. The legacy
    // tables stay in place, frozen, as the recovery path. See anchored-comments-migration.ts.
    name: '073-anchored-comment-threads',
    run: migrateAnchoredComments,
  },
  {
    // Whether the session's loaded agent adapter can steer (take input mid-turn), from
    // the VM agent's activity report. NULL means not yet reported (older agents never
    // report it); the browser then keeps offering Steer as before.
    name: '074-session-state-steering-supported',
    run(sql) {
      const existing = new Set(
        sql
          .exec('PRAGMA table_info(session_state)')
          .toArray()
          .map((column) => column.name)
      );
      if (!existing.has('steering_supported')) {
        sql.exec('ALTER TABLE session_state ADD COLUMN steering_supported INTEGER');
      }
    },
  },
  {
    // Who wrote a schedule's prompt (constitution XV): 'human', 'agent' or 'sam'. An
    // agent-written message_session prompt is delivered as a SAM notice naming the schedule,
    // never as a plain chat message. Existing rows keep NULL and deliver as before; they are
    // one-off schedules that expire within the schedule lifetime cap.
    name: '075-schedule-prompt-author',
    run(sql) {
      sql.exec('ALTER TABLE project_schedules ADD COLUMN prompt_author TEXT');
    },
  },
  {
    // Archive write-generation fence. Counts every write to the rows an archive terminal
    // version covers, for a session whose source intent has not flipped yet, so the archive
    // flip can prove "unchanged since prepare" in O(1) instead of re-hashing the whole session
    // on the root object. The triggers fire on any writer, including ones that bypass the
    // transcript write fence, and count only real changes to hashed columns. Column lists are
    // literal on purpose: a migration must not change when later code edits its constants.
    name: '076-archive-source-write-generation',
    run(sql) {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS project_data_archive_source_write_generation (
          session_id TEXT PRIMARY KEY,
          generation INTEGER NOT NULL DEFAULT 0
        )
      `);
      const intentColumns = new Set(
        sql
          .exec('PRAGMA table_info(project_data_archive_source_intents)')
          .toArray()
          .map((column) => column.name)
      );
      if (!intentColumns.has('prepared_write_generation')) {
        sql.exec(
          'ALTER TABLE project_data_archive_source_intents ADD COLUMN prepared_write_generation INTEGER'
        );
      }
      if (!intentColumns.has('terminal_components_json')) {
        sql.exec(
          'ALTER TABLE project_data_archive_source_intents ADD COLUMN terminal_components_json TEXT'
        );
      }
      for (const statement of ARCHIVE_WRITE_GENERATION_TRIGGERS) sql.exec(statement);
    },
  },
  {
    name: '077-project-event-storage-cost-indexes',
    run: (sql) => {
      // Matching reads subscription match keys, never these event dimensions.
      // Keep delivery uniqueness, event identity, received time, channel history,
      // and the credential-window expression index.
      sql.exec('DROP INDEX IF EXISTS idx_project_events_project_source_type');
      sql.exec('DROP INDEX IF EXISTS idx_project_events_project_subject');
      sql.exec('DROP INDEX IF EXISTS idx_project_events_project_severity');
      sql.exec('DROP INDEX IF EXISTS idx_project_events_audience');
      // SQLite checks this FK with event_id alone when deleting an event.
      // A project_id-leading index scans every match for each deleted event.
      sql.exec(`CREATE INDEX IF NOT EXISTS idx_project_event_matches_event_id
        ON project_event_matches(event_id)`);
    },
  },
  {
    name: '078-message-stream-ingest-state',
    run(sql) {
      // NULL is the grandfathered representation: every old row remains readable,
      // commentable and archivable. Only newly created canonical rows may grow.
      sql.exec('ALTER TABLE chat_sessions ADD COLUMN stream_ingest_state TEXT');
    },
  },
  {
    name: '079-chat-session-sequence-watermark',
    run(sql) {
      // NULL means the pre-migration transcript has not been measured yet.
      // Lazy initialization avoids scanning every historical session on deploy.
      sql.exec('ALTER TABLE chat_sessions ADD COLUMN last_message_sequence INTEGER');
      // Detect writes from an older build after a rollback/rolling upgrade.
      sql.exec('ALTER TABLE chat_sessions ADD COLUMN last_message_sequence_count INTEGER');
    },
  },
  {
    name: '080-policy-inject-mode',
    run(sql) {
      // Per-policy inject mode for get_instructions (idea 01M6SPMDHY2F2BPVD933B9FYJZ).
      //
      // STRICTLY ADDITIVE (rules 31 / 63): one ADD COLUMN, no table recreation, no DROP.
      //
      // The default is the value every existing row must have: pinned, meaning injected in
      // full into every session, which is what every policy does today. Deploying this
      // migration therefore changes no policy text that any session receives. This is not an override
      // layer over another value (the stored-override case in rule 73), so NOT NULL with the
      // real default is correct here; the row parser also reads a missing or unknown value
      // as pinned, so a bad value fails toward full injection rather than toward hiding.
      sql.exec(
        "ALTER TABLE project_policies ADD COLUMN inject_mode TEXT NOT NULL DEFAULT 'pinned'"
      );
    },
  },
  {
    name: '081-anchored-comment-inbox-item',
    run(sql) {
      // Inbox slice H1: discussion on an inbox item (a human task) is a third anchor kind in the
      // shared comment tables, scoped to the asks id (anchored-comment-scope.ts).
      //
      // STRICTLY ADDITIVE (rules 31 / 63): one nullable ADD COLUMN, no table recreation, no
      // DROP, and no existing predicate changes. Its CHECK ties an inbox-item row to its column
      // (non-null, equal to scope_key, no file id) and keeps the column NULL on every other
      // kind, so every existing row passes unchanged. The existing table CHECKs already forbid
      // session and message columns on any non-message row.
      const existing = new Set(
        sql
          .exec('PRAGMA table_info(anchored_comment_threads)')
          .toArray()
          .map((row) => String(row.name))
      );
      if (existing.has('inbox_item_id')) return;
      sql.exec(
        "ALTER TABLE anchored_comment_threads ADD COLUMN inbox_item_id TEXT CHECK ((anchor_kind = 'inbox_item' AND inbox_item_id IS NOT NULL AND scope_key = inbox_item_id AND file_id IS NULL) OR (anchor_kind <> 'inbox_item' AND inbox_item_id IS NULL))"
      );
    },
  },
  {
    name: '082-attention-marker-inbox-archived',
    run(sql) {
      // Every inbox archive is silent (Raphaël, 2026-11-17). A pending ACP interaction archived
      // from the inbox must leave the inbox without resolving its marker: the marker is what keeps
      // SAM's silent-agent reconciliation from cancelling a prompt that is waiting on that
      // interaction. STRICTLY ADDITIVE (rules 31 / 63): one nullable ADD COLUMN; no existing
      // predicate changes, and every existing row reads NULL (not archived from the inbox).
      const existing = new Set(
        sql
          .exec('PRAGMA table_info(session_attention_markers)')
          .toArray()
          .map((row) => String(row.name))
      );
      if (!existing.has('inbox_archived_at'))
        sql.exec('ALTER TABLE session_attention_markers ADD COLUMN inbox_archived_at INTEGER');
      // The summary delta re-reads chats whose markers were archived since the last sync; this
      // keeps that lookup on an index like its created_at / resolved_at siblings.
      sql.exec(
        'CREATE INDEX IF NOT EXISTS idx_attention_inbox_archived_at ON session_attention_markers(inbox_archived_at)'
      );
    },
  },
  {
    // When the VM agent began bringing this chat back after its own restart (its restart
    // report's startedAt). Every agent start reports `recovering`, a wake and a first start
    // too, so the browser reads this to say "Agent restarting" only for a real restart.
    // Written only by the VM agent's restart report; cleared by any activity other than
    // `recovering`. STRICTLY ADDITIVE (rules 31 / 63): one nullable ADD COLUMN, no predicate
    // reads it, and every existing row reads NULL (not restarting).
    name: '083-session-state-agent-restart-started-at',
    run(sql) {
      const existing = new Set(
        sql
          .exec('PRAGMA table_info(session_state)')
          .toArray()
          .map((column) => String(column.name))
      );
      if (!existing.has('agent_restart_started_at'))
        sql.exec('ALTER TABLE session_state ADD COLUMN agent_restart_started_at INTEGER');
    },
  },
  // Retired before release: `072-anchored-comment-threads` ran on staging only (renumbered to
  // 073 after another 072 merged first). That name may not be reused.
  // Retired before release: `059-message-upload-parts` ran on staging only. Objects
  // that ran it keep an unused `message_upload_parts` table, since DO migrations
  // never drop tables, so neither that migration name nor that table name may be reused.
];

/**
 * The 18 triggers of migration 076, frozen as literal SQL (a migration must not change when
 * later code edits its constants). Three per covered table: INSERT and DELETE count a write to a
 * fenced, unflipped session; UPDATE counts only when a column the terminal version hashes
 * changed, and bumps both the old and the new session when a row moves between sessions.
 * `tests/unit/durable-objects/project-data-archive-write-generation.test.ts` pins the watched
 * columns to `archiveTerminalHashedColumns()`.
 */
const ARCHIVE_WRITE_GENERATION_TRIGGERS: readonly string[] = [
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_chat_messages_insert
      AFTER INSERT ON chat_messages
      WHEN EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      BEGIN INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT NEW.session_id, 1 WHERE EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1; END`,
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_chat_messages_delete
      AFTER DELETE ON chat_messages
      WHEN EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      BEGIN INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT OLD.session_id, 1 WHERE EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1; END`,
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_chat_messages_update
      AFTER UPDATE ON chat_messages
      WHEN (OLD.id IS NOT NEW.id OR OLD.session_id IS NOT NEW.session_id OR OLD.role IS NOT NEW.role OR OLD.content IS NOT NEW.content OR OLD.tool_metadata IS NOT NEW.tool_metadata OR OLD.created_at IS NOT NEW.created_at OR OLD.sequence IS NOT NEW.sequence OR OLD.origin IS NOT NEW.origin)
      BEGIN
      INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT OLD.session_id, 1 WHERE EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1;
      INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT NEW.session_id, 1 WHERE OLD.session_id IS NOT NEW.session_id AND EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1;
      END`,
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_chat_messages_grouped_insert
      AFTER INSERT ON chat_messages_grouped
      WHEN EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      BEGIN INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT NEW.session_id, 1 WHERE EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1; END`,
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_chat_messages_grouped_delete
      AFTER DELETE ON chat_messages_grouped
      WHEN EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      BEGIN INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT OLD.session_id, 1 WHERE EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1; END`,
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_chat_messages_grouped_update
      AFTER UPDATE ON chat_messages_grouped
      WHEN (OLD.id IS NOT NEW.id OR OLD.session_id IS NOT NEW.session_id OR OLD.role IS NOT NEW.role OR OLD.content IS NOT NEW.content OR OLD.created_at IS NOT NEW.created_at)
      BEGIN
      INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT OLD.session_id, 1 WHERE EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1;
      INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT NEW.session_id, 1 WHERE OLD.session_id IS NOT NEW.session_id AND EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1;
      END`,
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_tool_payload_archives_insert
      AFTER INSERT ON tool_payload_archives
      WHEN EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      BEGIN INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT NEW.session_id, 1 WHERE EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1; END`,
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_tool_payload_archives_delete
      AFTER DELETE ON tool_payload_archives
      WHEN EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      BEGIN INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT OLD.session_id, 1 WHERE EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1; END`,
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_tool_payload_archives_update
      AFTER UPDATE ON tool_payload_archives
      WHEN (OLD.message_id IS NOT NEW.message_id OR OLD.session_id IS NOT NEW.session_id OR OLD.r2_key IS NOT NEW.r2_key OR OLD.content_bytes IS NOT NEW.content_bytes OR OLD.tool_metadata_bytes IS NOT NEW.tool_metadata_bytes OR OLD.archived_at IS NOT NEW.archived_at OR OLD.message_created_at IS NOT NEW.message_created_at OR OLD.message_sequence IS NOT NEW.message_sequence OR OLD.archive_version IS NOT NEW.archive_version OR OLD.archive_body_bytes IS NOT NEW.archive_body_bytes OR OLD.archive_body_sha256 IS NOT NEW.archive_body_sha256 OR OLD.root_object_bytes IS NOT NEW.root_object_bytes OR OLD.root_object_sha256 IS NOT NEW.root_object_sha256 OR OLD.verified_object_count IS NOT NEW.verified_object_count OR OLD.source_tool_metadata_sha256 IS NOT NEW.source_tool_metadata_sha256)
      BEGIN
      INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT OLD.session_id, 1 WHERE EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1;
      INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT NEW.session_id, 1 WHERE OLD.session_id IS NOT NEW.session_id AND EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.session_id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1;
      END`,
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_chat_sessions_insert
      AFTER INSERT ON chat_sessions
      WHEN EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      BEGIN INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT NEW.id, 1 WHERE EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1; END`,
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_chat_sessions_delete
      AFTER DELETE ON chat_sessions
      WHEN EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      BEGIN INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT OLD.id, 1 WHERE EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1; END`,
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_chat_sessions_update
      AFTER UPDATE ON chat_sessions
      WHEN (OLD.id IS NOT NEW.id OR OLD.workspace_id IS NOT NEW.workspace_id OR OLD.task_id IS NOT NEW.task_id OR OLD.created_by_user_id IS NOT NEW.created_by_user_id OR OLD.topic IS NOT NEW.topic OR OLD.status IS NOT NEW.status OR OLD.message_count IS NOT NEW.message_count OR OLD.started_at IS NOT NEW.started_at OR OLD.ended_at IS NOT NEW.ended_at OR OLD.created_at IS NOT NEW.created_at OR OLD.updated_at IS NOT NEW.updated_at OR OLD.agent_completed_at IS NOT NEW.agent_completed_at OR OLD.materialized_at IS NOT NEW.materialized_at OR OLD.materialized_through_created_at IS NOT NEW.materialized_through_created_at OR OLD.materialized_through_sequence IS NOT NEW.materialized_through_sequence OR OLD.terminal_reconcile_deferred_until IS NOT NEW.terminal_reconcile_deferred_until OR OLD.terminal_reconcile_defer_reason IS NOT NEW.terminal_reconcile_defer_reason OR OLD.search_index_state IS NOT NEW.search_index_state OR OLD.search_index_updated_at IS NOT NEW.search_index_updated_at OR OLD.search_index_degradation_reason IS NOT NEW.search_index_degradation_reason)
      BEGIN
      INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT OLD.id, 1 WHERE EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1;
      INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT NEW.id, 1 WHERE OLD.id IS NOT NEW.id AND EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.id AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1;
      END`,
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_anchored_comment_threads_insert
      AFTER INSERT ON anchored_comment_threads
      WHEN EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.scope_key AND i.state NOT IN ('source_deleted', 'rehome_exported')) AND NEW.anchor_kind = 'message'
      BEGIN INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT NEW.scope_key, 1 WHERE EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.scope_key AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1; END`,
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_anchored_comment_threads_delete
      AFTER DELETE ON anchored_comment_threads
      WHEN EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.scope_key AND i.state NOT IN ('source_deleted', 'rehome_exported')) AND OLD.anchor_kind = 'message'
      BEGIN INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT OLD.scope_key, 1 WHERE EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.scope_key AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1; END`,
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_anchored_comment_threads_update
      AFTER UPDATE ON anchored_comment_threads
      WHEN (OLD.anchor_kind IS NOT NEW.anchor_kind OR OLD.scope_key IS NOT NEW.scope_key)
      BEGIN
      INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT OLD.scope_key, 1 WHERE OLD.anchor_kind = 'message' AND EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.scope_key AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1;
      INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT NEW.scope_key, 1 WHERE OLD.scope_key IS NOT NEW.scope_key AND NEW.anchor_kind = 'message' AND EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.scope_key AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1;
      END`,
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_anchored_comment_replies_insert
      AFTER INSERT ON anchored_comment_replies
      WHEN EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.scope_key AND i.state NOT IN ('source_deleted', 'rehome_exported')) AND NEW.anchor_kind = 'message'
      BEGIN INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT NEW.scope_key, 1 WHERE EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.scope_key AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1; END`,
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_anchored_comment_replies_delete
      AFTER DELETE ON anchored_comment_replies
      WHEN EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.scope_key AND i.state NOT IN ('source_deleted', 'rehome_exported')) AND OLD.anchor_kind = 'message'
      BEGIN INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT OLD.scope_key, 1 WHERE EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.scope_key AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1; END`,
  `CREATE TRIGGER IF NOT EXISTS archive_write_generation_anchored_comment_replies_update
      AFTER UPDATE ON anchored_comment_replies
      WHEN (OLD.anchor_kind IS NOT NEW.anchor_kind OR OLD.scope_key IS NOT NEW.scope_key)
      BEGIN
      INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT OLD.scope_key, 1 WHERE OLD.anchor_kind = 'message' AND EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = OLD.scope_key AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1;
      INSERT INTO project_data_archive_source_write_generation (session_id, generation)
      SELECT NEW.scope_key, 1 WHERE OLD.scope_key IS NOT NEW.scope_key AND NEW.anchor_kind = 'message' AND EXISTS (SELECT 1 FROM project_data_archive_source_intents i
      WHERE i.session_id = NEW.scope_key AND i.state NOT IN ('source_deleted', 'rehome_exported'))
      ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1;
      END`,
];

/**
 * Run pending migrations inside a transaction.
 * Call this from `blockConcurrencyWhile()` in the DO constructor.
 */
export function runMigrations(sql: SqlStorage): void {
  // Ensure migrations tracking table exists
  sql.exec(`
    CREATE TABLE IF NOT EXISTS migrations (
      name TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `);

  // Get set of already-applied migrations
  const applied = new Set<string>();
  const rows = sql.exec('SELECT name FROM migrations').toArray();
  for (const row of rows) {
    applied.add(parseMigrationName(row));
  }

  // Run each pending migration
  for (const migration of MIGRATIONS) {
    if (!applied.has(migration.name)) {
      migration.run(sql);
      sql.exec(
        'INSERT INTO migrations (name, applied_at) VALUES (?, ?)',
        migration.name,
        Date.now()
      );
    }
  }
}
