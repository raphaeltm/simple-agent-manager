/**
 * The sleep-preserved terminal-status authority against a real SQL engine
 * (`.claude/rules/28`): the reaper ownership predicate must mirror the sleep
 * claimer for failed tasks, and the "sleep gave up" definition must mean the same
 * thing in TypeScript (the exhaustion release) and SQL (the reapers).
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../../../src/db/schema';
import { selectSweepCandidates } from '../../../src/scheduled/session-sleep-candidates';
import { startupFailureSleepSnapshotOwnershipSql } from '../../../src/services/instant-startup-sleep-ownership';
import { rearmPreservationBlockedSleep } from '../../../src/services/session-sleep-fallback-state';
import {
  restorableOrInFlightSleepSnapshotPredicateSql,
  sleepLifecyclePredicateBindings,
} from '../../../src/services/session-snapshot-sleep-predicate';
import {
  exhaustedSessionSleepSql,
  isSessionSleepExhausted,
  type SessionSleepAttemptState,
  sleepLifecycleOwnsTerminalTaskWorkspaceSql,
} from '../../../src/services/sleep-preserved-task-status';
import { createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const NOW = '2026-09-25T11:00:00.000Z';
const MAX_SLEEP_ATTEMPTS = 9;
const REARMABLE_REASONS = [
  'no_git_baseline',
  'commit_objects_unavailable',
  'recovery_point_expired',
  'unsupported_runtime',
  'retry_ceiling',
  'teardown_unconfirmed',
];
function blockedRecord(blockedReason: string): string {
  return JSON.stringify({
    version: 1,
    outcome: 'blocked',
    trigger: 'attempt_budget',
    blockedReason,
    decidedAt: NOW,
    episodeStartedAt: NOW,
    failedAttempts: 9,
    lastError: 'Snapshot failed',
    recoveryPoint: null,
  });
}

describe('sleep-preserved task status authority', () => {
  let sqlite: Database.Database;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    createSchemaTables(sqlite, [
      schema.nodes,
      schema.workspaces,
      schema.tasks,
      schema.agentSessions,
      schema.sessionSnapshots,
    ]);
  });

  afterEach(() => sqlite.close());

  function seedSnapshot(row: Partial<SessionSleepAttemptState>) {
    sqlite
      .prepare(
        `INSERT INTO session_snapshots
           (id, project_id, workspace_id, user_id, chat_session_id, runtime, status, degradation,
            manifest_r2_key, expires_at, sleeping_at, sleep_status, sleep_after, capture_generation,
            sleep_attempts, recovery_attempts, sleep_fallback_json, created_at, updated_at)
         VALUES ('snapshot-1', 'project-1', 'ws-1', 'user-1', 'chat-1', 'vm', ?, ?, 'manifest.json',
                 ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
      )
      .run(
        row.status ?? 'available',
        row.status === 'degraded' ? 'transcript-only' : 'none',
        NOW,
        row.sleepingAt ?? null,
        row.sleepStatus ?? null,
        row.sleepAfter ?? null,
        row.captureGeneration ?? null,
        row.sleepAttempts ?? 0,
        row.sleepFallbackJson ?? null,
        NOW,
        NOW
      );
  }

  describe('the given-up sleep definition', () => {
    const spent = MAX_SLEEP_ATTEMPTS;
    const rows: Array<[string, Partial<SessionSleepAttemptState>, boolean]> = [
      [
        'legacy failure with its budget spent',
        { sleepStatus: 'failed', sleepAttempts: spent },
        false,
      ],
      // Legacy failed rows remain sweep-owned at any attempt count.
      [
        'failed with budget left and no retry time',
        { sleepStatus: 'failed', sleepAttempts: 3 },
        false,
      ],
      ['terminally refused', { sleepStatus: 'terminal_failed' }, true],
      ...REARMABLE_REASONS.map((reason): [string, Partial<SessionSleepAttemptState>, boolean] => [
        `legacy blocked ${reason}`,
        { sleepStatus: 'terminal_failed', sleepFallbackJson: blockedRecord(reason) },
        false,
      ]),
      [
        'runtime changed',
        { sleepStatus: 'terminal_failed', sleepFallbackJson: blockedRecord('runtime_changed') },
        true,
      ],
      ...[
        [
          'boolean version',
          blockedRecord('no_git_baseline').replace('"version":1', '"version":true'),
          true,
        ],
        [
          'numeric version 1.0',
          blockedRecord('no_git_baseline').replace('"version":1', '"version":1.0'),
          false,
        ],
        [
          'incomplete recovery point',
          blockedRecord('no_git_baseline').replace('"recoveryPoint":null', '"recoveryPoint":{}'),
          true,
        ],
        [
          'complete recovery point',
          JSON.stringify({
            ...JSON.parse(blockedRecord('no_git_baseline')),
            recoveryPoint: {
              generation: 'generation-1',
              commit: 'abc123',
              branch: 'feature/sleep',
              detached: false,
              upstream: null,
              capturedAt: NOW,
              snapshotStatus: 'degraded',
              degradation: 'wip-skipped',
              workingTreeSaved: false,
              homeSaved: true,
            },
          }),
          false,
        ],
      ].map(([label, record, exhausted]): [string, Partial<SessionSleepAttemptState>, boolean] => [
        String(label),
        { sleepStatus: 'terminal_failed', sleepFallbackJson: String(record) },
        Boolean(exhausted),
      ]),
      ['invalid fallback JSON', { sleepStatus: 'terminal_failed', sleepFallbackJson: '{' }, true],
      [
        'incomplete fallback record',
        {
          sleepStatus: 'terminal_failed',
          sleepFallbackJson: '{"version":1,"outcome":"blocked","blockedReason":"no_git_baseline"}',
        },
        true,
      ],
      [
        'unsupported record version',
        {
          sleepStatus: 'terminal_failed',
          sleepFallbackJson: blockedRecord('no_git_baseline').replace('"version":1', '"version":2'),
        },
        true,
      ],
      [
        'failed with a retry scheduled',
        { sleepStatus: 'failed', sleepAfter: NOW, sleepAttempts: spent },
        false,
      ],
      [
        'a degraded capture with no retry left',
        { sleepStatus: 'failed', status: 'degraded', sleepAttempts: spent },
        false,
      ],
      [
        'a capture in progress with no retry left',
        { sleepStatus: 'failed', captureGeneration: 'g-2', sleepAttempts: spent },
        false,
      ],
      [
        'a degraded capture inside its bounded episode',
        { sleepStatus: 'failed', status: 'degraded', sleepAfter: NOW, sleepAttempts: spent },
        false,
      ],
      ['scheduled', { sleepStatus: 'scheduled', sleepAfter: NOW }, false],
      ['in flight', { sleepStatus: 'preparing' }, false],
      ['asleep', { sleepStatus: 'sleeping', sleepingAt: NOW }, false],
      ['never scheduled', {}, false],
    ];

    it.each(rows)('%s: TypeScript and SQL agree', (_label, row, exhausted) => {
      seedSnapshot(row);
      const sqlAnswer = sqlite
        .prepare(`SELECT ${exhaustedSessionSleepSql("'chat-1'", MAX_SLEEP_ATTEMPTS)} AS exhausted`)
        .get() as { exhausted: number };

      expect(
        isSessionSleepExhausted(
          {
            sleepingAt: row.sleepingAt ?? null,
            sleepAfter: row.sleepAfter ?? null,
            sleepStatus: row.sleepStatus ?? null,
            sleepAttempts: row.sleepAttempts ?? 0,
            sleepFallbackJson: row.sleepFallbackJson ?? null,
            status: row.status ?? 'available',
            captureGeneration: row.captureGeneration ?? null,
          },
          MAX_SLEEP_ATTEMPTS
        )
      ).toBe(exhausted);
      expect(sqlAnswer.exhausted === 1).toBe(exhausted);
    });
  });

  describe('which terminal-task workspaces the reapers must leave to the sleep lifecycle', () => {
    interface Fixture {
      taskStatus?: string;
      workspaceStatus?: string;
      chatSessionId?: string | null;
      projectId?: string | null;
      node?: { role: string; runtime: string } | null;
      agentStatus?: string | null;
      snapshot?: Partial<SessionSleepAttemptState> | null;
      startupIntent?: string;
      snapshotGeneration?: string | null;
      captureClaim?: {
        at: string;
        workspace?: string;
        project?: string;
        claimId?: string | null;
        chat?: string;
        stoppingSince?: string | null;
      };
    }

    function owned(fixture: Fixture): boolean {
      const node = fixture.node === undefined ? { role: 'workspace', runtime: 'vm' } : fixture.node;
      if (node) {
        sqlite
          .prepare(
            `INSERT INTO nodes (id, user_id, status, node_role, runtime)
             VALUES ('node-1', 'user-1', 'running', ?, ?)`
          )
          .run(node.role, node.runtime);
      }
      sqlite
        .prepare(
          `INSERT INTO workspaces (id, node_id, project_id, user_id, chat_session_id, status)
           VALUES ('ws-1', ?, ?, 'user-1', ?, ?)`
        )
        .run(
          node ? 'node-1' : null,
          fixture.projectId === undefined ? 'project-1' : fixture.projectId,
          fixture.chatSessionId === undefined ? 'chat-1' : fixture.chatSessionId,
          fixture.workspaceStatus ?? 'running'
        );
      sqlite
        .prepare(
          `INSERT INTO tasks (id, project_id, user_id, workspace_id, status)
           VALUES ('task-1', 'project-1', 'user-1', 'ws-1', ?)`
        )
        .run(fixture.taskStatus ?? 'failed');
      if (fixture.agentStatus !== null) {
        sqlite
          .prepare(
            `INSERT INTO agent_sessions (id, workspace_id, status, created_at)
             VALUES ('agent-1', 'ws-1', ?, ?)`
          )
          .run(fixture.agentStatus ?? 'running', NOW);
      }
      if (fixture.snapshot) seedSnapshot(fixture.snapshot);
      if (fixture.startupIntent !== undefined) {
        sqlite.exec(
          "UPDATE nodes SET runtime_incarnation_id='incarnation'; UPDATE tasks SET chat_session_id='chat-1'; UPDATE agent_sessions SET user_id='user-1'"
        );
        sqlite
          .prepare(
            `UPDATE session_snapshots SET workspace_id='ws-1', node_id='node-1',
          project_id='project-1', user_id='user-1', agent_session_id='agent-1', runtime='cf-container',
          startup_failure_intent_json=?`
          )
          .run(fixture.startupIntent);
      }
      if (fixture.captureClaim) {
        const claim = fixture.captureClaim;
        sqlite
          .prepare(
            `UPDATE session_snapshots SET sleep_claim_id = ?, sleep_claimed_at = ?, workspace_id = ?, project_id = ?, chat_session_id = ?, sleep_stopping_since = ?`
          )
          .run(
            claim.claimId === undefined ? 'claim-1' : claim.claimId,
            claim.at,
            claim.workspace ?? 'ws-1',
            claim.project ?? 'project-1',
            claim.chat ?? 'chat-1',
            claim.stoppingSince ?? null
          );
      }
      if (fixture.snapshotGeneration !== undefined) {
        sqlite
          .prepare('UPDATE session_snapshots SET snapshot_generation = ?')
          .run(fixture.snapshotGeneration);
      }
      const row = sqlite
        .prepare(
          `SELECT ${sleepLifecycleOwnsTerminalTaskWorkspaceSql('t', 'w', MAX_SLEEP_ATTEMPTS)} AS owned
             FROM tasks t JOIN workspaces w ON w.id = t.workspace_id WHERE t.id = 'task-1'`
        )
        .get(new Date(Date.parse(NOW) - 30 * 60 * 1000).toISOString()) as { owned: number };
      return row.owned === 1;
    }

    const startupIntent = {
      version: 1,
      taskId: 'task-1',
      workspaceId: 'ws-1',
      nodeId: 'node-1',
      userId: 'user-1',
      projectId: 'project-1',
      chatSessionId: 'chat-1',
      agentSessionId: 'agent-1',
      nodeRuntimeIncarnationId: 'incarnation',
      workspaceGeneration: '',
    };
    it('retains the exact unpreserved startup source after budget quarantine without hot rearming', async () => {
      const record = blockedRecord('retry_ceiling');
      expect(
        owned({
          node: { role: 'workspace', runtime: 'cf-container' },
          agentStatus: 'error',
          snapshot: {
            sleepStatus: 'terminal_failed',
            sleepFallbackJson: record,
            sleepAttempts: 99,
          },
          startupIntent: JSON.stringify(startupIntent),
        })
      ).toBe(true);
      const query = sqlite.prepare(
        `SELECT ${restorableOrInFlightSleepSnapshotPredicateSql('s')} AS owned FROM session_snapshots s`
      );
      expect(query.get(...sleepLifecyclePredicateBindings({} as never, new Date(NOW)))).toEqual({
        owned: 1,
      });
      const db = drizzle(createSqliteD1(sqlite), { schema });
      expect(
        await selectSweepCandidates({} as never, db, new Date(NOW), 25, MAX_SLEEP_ATTEMPTS)
      ).toEqual([]);
      expect(
        await rearmPreservationBlockedSleep(db, {
          snapshotId: 'snapshot-1',
          recordJson: record,
          now: new Date(NOW),
        })
      ).toBe(false);
      sqlite.exec("UPDATE nodes SET runtime_incarnation_id='replacement'");
      expect(query.get(...sleepLifecyclePredicateBindings({} as never, new Date(NOW)))).toEqual({
        owned: 0,
      });
    });
    it.each(['claim-1', ''])(
      'recognizes a claimed startup capture without a due time only with a held claim (%s)',
      (claimId) => {
        expect(
          owned({
            node: { role: 'workspace', runtime: 'cf-container' },
            agentStatus: 'error',
            snapshot: { sleepStatus: 'preparing' },
            captureClaim: { at: NOW, claimId },
            startupIntent: JSON.stringify(startupIntent),
          })
        ).toBe(true);
        expect(
          sqlite
            .prepare(
              `SELECT ${startupFailureSleepSnapshotOwnershipSql('s')} AS owned FROM session_snapshots s`
            )
            .get()
        ).toEqual({ owned: claimId.length > 0 ? 1 : 0 });
      }
    );
    it.each([
      ['completed initial stop', 'claim-1', 'generation-1', undefined, true],
      ['initial stop with empty claim', '', 'generation-1', undefined, false],
      ['initial stop with no claim', null, 'generation-1', undefined, false],
      ['initial stop with empty generation', 'claim-1', '', undefined, false],
      ['initial stop with no generation', 'claim-1', null, undefined, false],
      ['null retry', 'claim-1', 'generation-1', null, false],
      ['empty retry', 'claim-1', 'generation-1', {}, false],
      ['string retry', 'claim-1', 'generation-1', 'invalid', false],
      ['array retry', 'claim-1', 'generation-1', [], false],
      [
        'retry missing generation',
        'claim-1',
        'generation-1',
        {
          owner: 'node_lifecycle',
          sleepClaimId: 'claim-1',
        },
        false,
      ],
      [
        'retry with wrong claim',
        'claim-1',
        'generation-1',
        {
          owner: 'node_lifecycle',
          sleepClaimId: 'wrong',
          snapshotGeneration: 'generation-1',
        },
        false,
      ],
      [
        'retry with wrong generation',
        'claim-1',
        'generation-1',
        {
          owner: 'node_lifecycle',
          sleepClaimId: 'claim-1',
          snapshotGeneration: 'wrong',
        },
        false,
      ],
      [
        'retry with unknown owner',
        'claim-1',
        'generation-1',
        {
          owner: 'unknown',
          sleepClaimId: 'claim-1',
          snapshotGeneration: 'generation-1',
        },
        false,
      ],
      [
        'exact queued retry',
        'claim-1',
        'generation-1',
        {
          owner: 'node_lifecycle',
          sleepClaimId: 'claim-1',
          snapshotGeneration: 'generation-1',
        },
        true,
      ],
    ] as const)(
      'checks stopping authority without a due time: %s',
      (_name, claimId, generation, retry, expected) => {
        owned({
          node: { role: 'workspace', runtime: 'cf-container' },
          agentStatus: 'error',
          snapshot: { sleepStatus: 'stopping' },
          snapshotGeneration: generation,
          captureClaim: { at: '2026-09-24T00:00:00.000Z', claimId },
          startupIntent: JSON.stringify({
            ...startupIntent,
            ...(retry === undefined ? {} : { sleepRetry: retry }),
          }),
        });
        // Query the shared production predicate directly: another reaper's
        // independent in-flight age branch must not mask this ownership check.
        expect(
          sqlite
            .prepare(
              `SELECT ${startupFailureSleepSnapshotOwnershipSql('s')} AS owned FROM session_snapshots s`
            )
            .get()
        ).toEqual({ owned: expected ? 1 : 0 });
      }
    );
    it.each(['scheduled', 'failed'])(
      'leaves exact startup preservation in %s to sleep despite an error agent',
      (sleepStatus) => {
        expect(
          owned({
            node: { role: 'workspace', runtime: 'cf-container' },
            agentStatus: 'error',
            snapshot: { sleepStatus, sleepAfter: NOW },
            startupIntent: JSON.stringify(startupIntent),
          })
        ).toBe(true);
      }
    );
    it.each(['handoff_pending', 'node_lifecycle', 'handoff_quarantined'])(
      'retains exact %s ownership beyond the ordinary age ceiling with no cron due time',
      (owner) => {
        expect(
          owned({
            node: { role: 'workspace', runtime: 'cf-container' },
            agentStatus: 'sleeping',
            snapshot: { sleepStatus: 'stopping' },
            captureClaim: { at: '2026-09-24T00:00:00.000Z' },
            startupIntent: JSON.stringify({
              ...startupIntent,
              sleepRetry: {
                owner,
                sleepClaimId: 'claim-1',
                snapshotGeneration: null,
              },
            }),
          })
        ).toBe(true);
        const predicate = restorableOrInFlightSleepSnapshotPredicateSql('s');
        const query = sqlite.prepare(`SELECT ${predicate} AS owned FROM session_snapshots s`);
        expect(query.get(...sleepLifecyclePredicateBindings({} as never, new Date(NOW)))).toEqual({
          owned: 1,
        });
        sqlite.exec("UPDATE nodes SET runtime_incarnation_id='replacement'");
        expect(query.get(...sleepLifecyclePredicateBindings({} as never, new Date(NOW)))).toEqual({
          owned: 0,
        });
      }
    );
    it('does not trust half-written queued ownership missing its generation field', () => {
      expect(
        owned({
          node: { role: 'workspace', runtime: 'cf-container' },
          agentStatus: 'error',
          snapshot: { sleepStatus: 'stopping' },
          captureClaim: { at: '2026-09-24T00:00:00.000Z' },
          startupIntent: JSON.stringify({
            ...startupIntent,
            sleepRetry: {
              owner: 'node_lifecycle',
              sleepClaimId: 'claim-1',
            },
          }),
        })
      ).toBe(false);
    });
    it('does not trust queued ownership with a mismatched sleep claim', () => {
      expect(
        owned({
          node: { role: 'workspace', runtime: 'cf-container' },
          agentStatus: 'error',
          snapshot: { sleepStatus: 'stopping' },
          captureClaim: { at: '2026-09-24T00:00:00.000Z' },
          startupIntent: JSON.stringify({
            ...startupIntent,
            sleepRetry: {
              owner: 'node_lifecycle',
              sleepClaimId: 'another-claim',
              snapshotGeneration: null,
            },
          }),
        })
      ).toBe(false);
    });
    it.each(Object.keys(startupIntent))(
      'refuses startup preservation whose %s no longer matches',
      (key) => {
        expect(
          owned({
            node: { role: 'workspace', runtime: 'cf-container' },
            agentStatus: 'error',
            snapshot: { sleepStatus: 'scheduled', sleepAfter: NOW },
            startupIntent: JSON.stringify({ ...startupIntent, [key]: 'different' }),
          })
        ).toBe(false);
      }
    );
    it('does not let malformed JSON manufacture startup ownership', () => {
      expect(
        owned({
          node: { role: 'workspace', runtime: 'cf-container' },
          agentStatus: 'error',
          snapshot: { sleepStatus: 'scheduled', sleepAfter: NOW },
          startupIntent: '{broken',
        })
      ).toBe(false);
    });

    it.each<[string, Fixture]>([
      ['a claimable running VM', {}],
      [
        'a legacy failure at the attempt ceiling',
        { snapshot: { sleepStatus: 'failed', sleepAttempts: 9 } },
      ],
      [
        'a legacy degraded failure above the attempt ceiling',
        { snapshot: { sleepStatus: 'failed', status: 'degraded', sleepAttempts: 99 } },
      ],
      ...REARMABLE_REASONS.map((reason): [string, Fixture] => [
        `a preservation block for ${reason}`,
        { snapshot: { sleepStatus: 'terminal_failed', sleepFallbackJson: blockedRecord(reason) } },
      ]),
      ['a claimable Instant container', { node: { role: 'workspace', runtime: 'cf-container' } }],
      ['a workspace in recovery', { workspaceStatus: 'recovery' }],
      ['a sleep that is scheduled', { snapshot: { sleepStatus: 'scheduled', sleepAfter: NOW } }],
      [
        'a failed attempt with a retry left',
        { snapshot: { sleepStatus: 'failed', sleepAfter: NOW } },
      ],
      [
        'a degraded capture its bounded episode still retries',
        {
          snapshot: {
            sleepStatus: 'failed',
            status: 'degraded',
            sleepAfter: NOW,
            sleepAttempts: 9,
          },
        },
      ],
      [
        'a failed attempt re-armed by a raised budget',
        { snapshot: { sleepStatus: 'failed', sleepAttempts: 3 } },
      ],
      [
        'a runtime that already slept',
        {
          workspaceStatus: 'sleeping',
          agentStatus: 'sleeping',
          snapshot: { sleepStatus: 'sleeping', sleepingAt: NOW },
        },
      ],
    ])('keeps a failed task with %s', (_label, fixture) => {
      expect(owned(fixture)).toBe(true);
    });

    it.each<[string, Fixture]>([
      ['no chat link', { chatSessionId: null }],
      ['no project', { projectId: null }],
      ['no node', { node: null }],
      ['a deployment node', { node: { role: 'deployment', runtime: 'vm' } }],
      ['an agent session that errored', { agentStatus: 'error' }],
      ['no agent session', { agentStatus: null }],
      ['a stopped workspace', { workspaceStatus: 'stopped' }],
      ['a workspace still creating', { workspaceStatus: 'creating' }],

      ['a terminally refused sleep', { snapshot: { sleepStatus: 'terminal_failed' } }],
      [
        'a runtime identity change',
        {
          snapshot: {
            sleepStatus: 'terminal_failed',
            sleepFallbackJson: blockedRecord('runtime_changed'),
          },
        },
      ],
    ])('releases a failed task with %s to the reapers', (_label, fixture) => {
      expect(owned(fixture)).toBe(false);
    });

    it.each([
      ['preparing', 'vm'],
      ['stopping', 'vm'],
      ['preparing', 'cf-container'],
    ])('owns an error session during %s capture on %s', (sleepStatus, runtime) => {
      expect(
        owned({
          agentStatus: 'error',
          node: { role: 'workspace', runtime },
          snapshot: { sleepStatus },
          captureClaim: { at: NOW },
        })
      ).toBe(true);
    });

    it.each([
      ['stale', { at: '2026-09-25T10:00:00.000Z' }],
      ['wrong workspace', { at: NOW, workspace: 'other' }],
      ['wrong project', { at: NOW, project: 'other' }],
      ['wrong chat', { at: NOW, chat: 'other' }],
      ['no claim', { at: NOW, claimId: null }],
    ] as const)('releases an error session with a %s capture', (_label, captureClaim) => {
      expect(
        owned({ agentStatus: 'error', snapshot: { sleepStatus: 'preparing' }, captureClaim })
      ).toBe(false);
    });

    it.each(['failed', 'terminal_failed', 'scheduled'])(
      'does not treat %s as a live capture claim',
      (sleepStatus) => {
        expect(
          owned({ agentStatus: 'error', snapshot: { sleepStatus }, captureClaim: { at: NOW } })
        ).toBe(false);
      }
    );

    it('releases an already-slept capture despite a retained claim', () => {
      expect(
        owned({
          agentStatus: 'error',
          snapshot: { sleepStatus: 'preparing', sleepingAt: NOW },
          captureClaim: { at: NOW },
        })
      ).toBe(false);
    });

    it.each([
      [
        'stale stopping start despite fresh claim',
        'stopping',
        NOW,
        '2026-09-25T10:00:00.000Z',
        false,
      ],
      [
        'fresh stopping start despite stale claim',
        'stopping',
        '2026-09-25T10:00:00.000Z',
        NOW,
        true,
      ],
      ['stopping claim fallback', 'stopping', NOW, null, true],
      [
        'stale preparing claim despite stopping timestamp',
        'preparing',
        '2026-09-25T10:00:00.000Z',
        NOW,
        false,
      ],
    ] as const)('%s', (_label, sleepStatus, at, stoppingSince, expected) => {
      expect(
        owned({
          agentStatus: 'error',
          snapshot: { sleepStatus },
          captureClaim: { at, stoppingSince },
        })
      ).toBe(expected);
    });

    it('keeps a completed task on its chat link alone (pre-existing behaviour)', () => {
      expect(
        owned({
          taskStatus: 'completed',
          node: { role: 'deployment', runtime: 'vm' },
          agentStatus: 'error',
          snapshot: { sleepStatus: 'terminal_failed' },
        })
      ).toBe(true);
    });

    it('never keeps a cancelled task', () => {
      expect(owned({ taskStatus: 'cancelled' })).toBe(false);
    });
  });
});
