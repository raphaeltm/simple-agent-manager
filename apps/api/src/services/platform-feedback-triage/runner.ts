import {
  DEFAULT_PLATFORM_FEEDBACK_TRIAGE_BUDGET_DEFER_MS,
  DEFAULT_PLATFORM_FEEDBACK_TRIAGE_CLAIM_TTL_MS,
  DEFAULT_PLATFORM_FEEDBACK_TRIAGE_ERROR_LIMIT,
  DEFAULT_PLATFORM_FEEDBACK_TRIAGE_EVIDENCE_LIMIT,
  DEFAULT_PLATFORM_FEEDBACK_TRIAGE_FAILURE_REASON_MAX_LENGTH,
  DEFAULT_PLATFORM_FEEDBACK_TRIAGE_GROUP_LIMIT,
  DEFAULT_PLATFORM_FEEDBACK_TRIAGE_MAX_FAILURES,
  DEFAULT_PLATFORM_FEEDBACK_TRIAGE_WINDOW_MINUTES,
} from '@simple-agent-manager/shared';

import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { ulid } from '../../lib/ulid';
import { runDebugDiagnosis, SCHEDULED_TRIAGE_DEBUG_FEATURE_KEY } from '../debug-agent';
import { ENVIRONMENT_REPORT_SQL } from '../environment-report-identity';
import {
  configuredFeedbackProjectId,
  expireQuietWatchedIncidents,
  loadWatchConfig,
} from '../platform-feedback-incidents';
import {
  classifyBudgetBlock,
  DEFAULT_PLATFORM_FEEDBACK_TRIAGE_IDEA_TITLE_MAX_LENGTH,
  groupPlatformErrors,
  ideaDescription,
  isLegacyGenericSummary,
  nextUtcDayStart,
  sanitizeFailureReason,
} from './grouping';
import { ownedIdeaStillUntouched, refreshOwnedIdea } from './idea-refresh';
import { positive } from './numbers';
import {
  annotateNodeAgentVersions,
  excludeFeedbackProjectTaskErrors,
  loadDueBudgetDeferredGroups,
  loadExistingTriageRows,
  readExistingTriageRow,
  recordGroupBudgetDeferral,
  recordGroupFailure,
  resolveExistingGroupSignatures,
} from './persistence';
import { prioritizeFeedbackGroups, shouldReopenExistingTriage } from './prioritization';
import type { ErrorRow, FeedbackTriageResult, FeedbackTriageTrigger, TriageDeps } from './types';
import { createWatchedRecorder } from './watched-recurrence';

export async function runPlatformFeedbackTriage(
  env: Env,
  trigger: FeedbackTriageTrigger,
  deps: TriageDeps = {}
): Promise<FeedbackTriageResult> {
  const projectId = await configuredFeedbackProjectId(env);
  const base: FeedbackTriageResult = {
    enabled: Boolean(projectId),
    trigger,
    groupsFound: 0,
    ideasCreated: 0,
    ideasUpdated: 0,
    groupsSkipped: 0,
    groupsFailed: 0,
    groupsBudgetDeferred: 0,
    watchedRecurrences: 0,
    watchedEscalated: 0,
    watchedExpired: 0,
    failureReasons: [],
  };
  if (!projectId) return base;
  const project = await env.DATABASE.prepare('SELECT id, user_id FROM projects WHERE id = ?')
    .bind(projectId)
    .first<{ id: string; user_id: string }>();
  if (!project)
    throw new Error('Configured Operations project does not reference an existing project');
  const now = deps.now?.() ?? Date.now();
  const watchConfig = await loadWatchConfig(env);
  const windowMinutes = positive(
    env.PLATFORM_FEEDBACK_TRIAGE_WINDOW_MINUTES,
    DEFAULT_PLATFORM_FEEDBACK_TRIAGE_WINDOW_MINUTES
  );
  const errorLimit = positive(
    env.PLATFORM_FEEDBACK_TRIAGE_ERROR_LIMIT,
    DEFAULT_PLATFORM_FEEDBACK_TRIAGE_ERROR_LIMIT
  );
  const groupLimit = positive(
    env.PLATFORM_FEEDBACK_TRIAGE_GROUP_LIMIT,
    DEFAULT_PLATFORM_FEEDBACK_TRIAGE_GROUP_LIMIT
  );
  const evidenceLimit = positive(
    env.PLATFORM_FEEDBACK_TRIAGE_EVIDENCE_LIMIT,
    DEFAULT_PLATFORM_FEEDBACK_TRIAGE_EVIDENCE_LIMIT
  );
  const claimTtl = positive(
    env.PLATFORM_FEEDBACK_TRIAGE_CLAIM_TTL_MS,
    DEFAULT_PLATFORM_FEEDBACK_TRIAGE_CLAIM_TTL_MS
  );
  const maxFailures = positive(
    env.PLATFORM_FEEDBACK_TRIAGE_MAX_FAILURES,
    DEFAULT_PLATFORM_FEEDBACK_TRIAGE_MAX_FAILURES
  );
  const budgetDeferMs = positive(
    env.PLATFORM_FEEDBACK_TRIAGE_BUDGET_DEFER_MS,
    DEFAULT_PLATFORM_FEEDBACK_TRIAGE_BUDGET_DEFER_MS
  );
  const failureReasonMaxLength = positive(
    env.PLATFORM_FEEDBACK_TRIAGE_FAILURE_REASON_MAX_LENGTH,
    DEFAULT_PLATFORM_FEEDBACK_TRIAGE_FAILURE_REASON_MAX_LENGTH
  );
  const ideaTitleMaxLength = positive(
    env.SAM_IDEA_TITLE_MAX_LENGTH,
    DEFAULT_PLATFORM_FEEDBACK_TRIAGE_IDEA_TITLE_MAX_LENGTH
  );
  const query = await env.OBSERVABILITY_DATABASE.prepare(
    `SELECT id, source, level, message, timestamp, task_id, node_id
     FROM platform_errors
     WHERE level IN ('error', 'warn') AND NOT ${ENVIRONMENT_REPORT_SQL}
       AND timestamp BETWEEN ? AND ?
     ORDER BY timestamp DESC LIMIT ?`
  )
    .bind(now - windowMinutes * 60_000, now, errorLimit)
    .all<ErrorRow>();
  const candidateRows = await excludeFeedbackProjectTaskErrors(
    env,
    query.results ?? [],
    project.id
  );
  const rowsWithAgentVersions = await annotateNodeAgentVersions(env, candidateRows);
  const grouped = await resolveExistingGroupSignatures(
    env,
    await groupPlatformErrors(rowsWithAgentVersions, evidenceLimit)
  );
  const dueBudgetDeferred = await loadDueBudgetDeferredGroups(
    env,
    now,
    new Set(grouped.map((group) => group.signature)),
    groupLimit,
    evidenceLimit
  );
  const candidateGroups = [...grouped, ...dueBudgetDeferred];
  const existingPriorityRows = await loadExistingTriageRows(
    env,
    candidateGroups.map((group) => group.signature)
  );
  // Watched signatures are recorded outside the group limit: no diagnosis, and a recurrence
  // not recorded in its window is not in the next one (`createWatchedRecorder`).
  const isWatched = (signature: string) =>
    existingPriorityRows.get(signature)?.queue_state === 'watching';
  const watchedGroups = candidateGroups.filter((group) => isWatched(group.signature));
  const groups = prioritizeFeedbackGroups(
    candidateGroups.filter((group) => !isWatched(group.signature)),
    existingPriorityRows,
    now
  ).slice(0, groupLimit);
  const result = { ...base, groupsFound: groups.length + watchedGroups.length };
  const diagnose = deps.diagnose ?? runDebugDiagnosis;
  const watched = createWatchedRecorder(env, result, {
    projectId: project.id,
    now,
    watchConfig,
    dedupeHorizonMs: 2 * windowMinutes * 60_000,
    ideaTitleMaxLength,
    ideaRefreshLimit: groupLimit,
    readEngagement: deps.readEngagement,
    trigger,
    failureReasonMaxLength,
  });
  await watched.recordAll(watchedGroups, existingPriorityRows);

  for (const [index, group] of groups.entries()) {
    const refs = JSON.stringify(group.evidence);
    await env.DATABASE.prepare(
      `INSERT OR IGNORE INTO platform_feedback_triages
      (signature, canonical_signature, source, summary, first_seen_at, last_seen_at, occurrence_count, evidence_refs,
       severity, queue_state, queued_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
    )
      .bind(
        group.signature,
        group.canonicalSignature ?? group.signature,
        group.source,
        group.summary,
        group.firstSeenAt,
        group.lastSeenAt,
        group.count,
        refs,
        group.severity,
        now
      )
      .run();
    const latestExisting = await readExistingTriageRow(env, group.signature);
    if (latestExisting?.queue_state === 'watching') {
      // Became watching after selection: count the recurrence; never reopen or re-triage.
      await watched.record(group, latestExisting);
      continue;
    }
    const reopenTerminal = shouldReopenExistingTriage(
      env,
      latestExisting ?? existingPriorityRows.get(group.signature),
      group
    );
    const ordinaryUpdate = await env.DATABASE.prepare(
      `UPDATE platform_feedback_triages SET first_seen_at = MIN(first_seen_at, ?),
      last_seen_at = MAX(last_seen_at, ?), occurrence_count = MAX(occurrence_count, ?),
      evidence_refs = ?, summary = COALESCE(?, summary),
      severity = CASE WHEN ? = 'error' THEN 'error' ELSE severity END,
      queue_state = CASE
        WHEN rejected_at IS NOT NULL THEN 'rejected'
        WHEN queue_state IN ('resolved', 'expired') AND ? THEN 'pending'
        ELSE queue_state
      END,
      queued_at = CASE
        WHEN rejected_at IS NOT NULL THEN queued_at
        WHEN queue_state IN ('resolved', 'expired') AND ? THEN ?
        WHEN queued_at IS NULL AND queue_state NOT IN ('resolved', 'expired') THEN ?
        ELSE queued_at
      END,
      expired_at = CASE WHEN queue_state = 'expired' AND ? THEN NULL ELSE expired_at END,
      updated_at = CURRENT_TIMESTAMP WHERE signature = ? AND queue_state <> 'watching'`
    )
      .bind(
        group.firstSeenAt,
        group.lastSeenAt,
        group.count,
        refs,
        // A group rebuilt from a pre-2026-11 row still carries the generic summary; keep the
        // stored value rather than writing that back.
        isLegacyGenericSummary(group.summary) ? null : group.summary,
        group.severity,
        reopenTerminal ? 1 : 0,
        reopenTerminal ? 1 : 0,
        now,
        now,
        reopenTerminal ? 1 : 0,
        group.signature
      )
      .run();
    if ((ordinaryUpdate.meta.changes ?? 0) === 0) {
      // The row became watching between the read above and this update: record it as watched.
      const current = await readExistingTriageRow(env, group.signature);
      if (current?.queue_state === 'watching') await watched.record(group, current);
      else result.groupsSkipped += 1;
      continue;
    }
    if (
      latestExisting &&
      ['resolved', 'expired'].includes(latestExisting.queue_state ?? '') &&
      !reopenTerminal
    ) {
      result.groupsSkipped += 1;
      continue;
    }
    const existing = await env.DATABASE.prepare(
      `SELECT t.idea_id, t.diagnosis_id, t.rejected_at, t.budget_deferred_until, t.queue_state
       FROM platform_feedback_triages t
      WHERE t.signature = ?`
    )
      .bind(group.signature)
      .first<{
        idea_id: string | null;
        diagnosis_id: string | null;
        rejected_at: number | null;
        budget_deferred_until: number | null;
        queue_state: string | null;
      }>();
    if (existing?.rejected_at) {
      result.groupsSkipped += 1;
      continue;
    }
    if (['resolved', 'expired'].includes(existing?.queue_state ?? '')) {
      result.groupsSkipped += 1;
      continue;
    }
    if (existing?.idea_id) {
      // One idea per signature: a re-occurrence refreshes the idea the pipeline still owns and
      // leaves an idea someone has taken up exactly as they left it.
      const untouched = await ownedIdeaStillUntouched(
        env,
        project.id,
        group.signature,
        deps.readEngagement
      );
      const updated =
        untouched &&
        (await refreshOwnedIdea(env, {
          group,
          signature: group.signature,
          ideaId: existing.idea_id,
          projectId: project.id,
          diagnosisId: existing.diagnosis_id ?? 'pending',
          ideaTitleMaxLength,
          writtenAt: new Date(now).toISOString(),
        }));
      if (updated) result.ideasUpdated += 1;
      else result.groupsSkipped += 1;
      continue;
    }
    if (existing?.budget_deferred_until && existing.budget_deferred_until > now) {
      result.groupsSkipped += 1;
      continue;
    }
    const claimToken = ulid();
    const claim = await env.DATABASE.prepare(
      `UPDATE platform_feedback_triages SET
        failure_count = CASE WHEN claim_expires_at IS NOT NULL AND claim_expires_at < ? THEN failure_count + 1 ELSE failure_count END,
        last_failure_reason = CASE WHEN claim_expires_at IS NOT NULL AND claim_expires_at < ? THEN ? ELSE last_failure_reason END,
        last_failed_at = CASE WHEN claim_expires_at IS NOT NULL AND claim_expires_at < ? THEN ? ELSE last_failed_at END,
        claim_token = ?,
        claim_expires_at = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE signature = ? AND idea_id IS NULL AND rejected_at IS NULL AND failure_count < ?
        AND queue_state = 'pending'
        AND (budget_deferred_until IS NULL OR budget_deferred_until <= ?)
        AND (claim_expires_at IS NULL OR claim_expires_at < ?)`
    )
      .bind(
        now,
        now,
        'stale claim reclaimed after lease expiry',
        now,
        now,
        claimToken,
        now + claimTtl,
        group.signature,
        maxFailures,
        now,
        now
      )
      .run();
    if ((claim.meta.changes ?? 0) !== 1) {
      result.groupsSkipped += 1;
      continue;
    }
    try {
      const representative = group.evidence[0];
      if (!representative) {
        await recordGroupFailure(
          env,
          group.signature,
          claimToken,
          now,
          maxFailures,
          'group had no representative evidence'
        );
        result.groupsFailed += 1;
        result.failureReasons.push('group had no representative evidence');
        continue;
      }
      const diagnosis = await diagnose(
        env,
        project.user_id,
        { errorId: representative.errorId },
        { featureKey: SCHEDULED_TRIAGE_DEBUG_FEATURE_KEY }
      );
      const ideaId = ulid();
      const isoNow = new Date(now).toISOString();
      const committed = await env.DATABASE.batch([
        env.DATABASE.prepare(
          // `is_idea = 1` so the Ideas list can find it; `triggered_by = 'incident'` so it
          // folds into "Filed by agents" rather than crowding the ideas people wrote.
          `INSERT INTO tasks (id, project_id, user_id, title, description, status, is_idea, priority,
          task_mode, dispatch_depth, created_by, created_at, updated_at, triggered_by)
          SELECT ?, ?, ?, ?, ?, 'draft', 1, 0, 'task', 0, ?, ?, ?, 'incident'
          WHERE EXISTS (SELECT 1 FROM platform_feedback_triages
          WHERE signature = ? AND claim_token = ? AND idea_id IS NULL)`
        ).bind(
          ideaId,
          project.id,
          project.user_id,
          group.summary.slice(0, ideaTitleMaxLength),
          ideaDescription(group, diagnosis.id),
          project.user_id,
          isoNow,
          isoNow,
          group.signature,
          claimToken
        ),
        env.DATABASE.prepare(
          `UPDATE platform_feedback_triages SET diagnosis_id = ?, idea_id = ?, idea_owned_at = ?,
          claim_token = NULL, claim_expires_at = NULL, budget_deferred_until = NULL,
          budget_deferred_reason = NULL, updated_at = CURRENT_TIMESTAMP
          WHERE signature = ? AND claim_token = ?`
        ).bind(diagnosis.id, ideaId, isoNow, group.signature, claimToken),
      ]);
      const insertChanges = committed[0]?.meta.changes ?? 0;
      const linkChanges = committed[1]?.meta.changes ?? 0;
      if (insertChanges === 1 && linkChanges === 1) {
        result.ideasCreated += 1;
      } else if (insertChanges === 0 && linkChanges === 0) {
        result.groupsSkipped += 1;
      } else {
        throw new Error('Platform feedback triage claim commit was inconsistent');
      }
    } catch (cause) {
      const reason = sanitizeFailureReason(cause, failureReasonMaxLength);
      const budgetBlock = classifyBudgetBlock(reason);
      if (budgetBlock) {
        const deferredUntil = budgetBlock === 'daily' ? nextUtcDayStart(now) : now + budgetDeferMs;
        const recorded = await recordGroupBudgetDeferral(
          env,
          group.signature,
          claimToken,
          now,
          reason,
          deferredUntil
        );
        if (recorded) result.groupsBudgetDeferred += 1;
        else result.groupsSkipped += 1;
        log.warn('platform-feedback-triage.group-budget-deferred', {
          trigger,
          signature: group.signature.slice(0, 16),
          reason,
          deferredUntil,
        });
        if (budgetBlock === 'daily') {
          result.groupsSkipped += groups.length - index - 1;
          break;
        }
        continue;
      }
      const marked = await recordGroupFailure(
        env,
        group.signature,
        claimToken,
        now,
        maxFailures,
        reason
      );
      result.groupsFailed += 1;
      result.failureReasons.push(reason);
      log.warn('platform-feedback-triage.group-failed', {
        trigger,
        signature: group.signature.slice(0, 16),
        reason,
        rejected: marked.rejected,
      });
    }
  }
  // After this window's recurrences are recorded, so a still-recurring signature stays watched.
  // A full error window may have hidden a watched signature's recurrence behind a noisier one
  // (the fetch is newest-first, capped at the error limit), so expiry waits for a window that
  // shows everything.
  const errorWindowTruncated = (query.results ?? []).length >= errorLimit;
  if (errorWindowTruncated) {
    result.watchedExpired = 0;
    result.watchExpirySkipped = 'error_window_truncated';
    log.info('platform-feedback-triage.watch-expiry-skipped', {
      trigger,
      reason: 'error_window_truncated',
      errorLimit,
    });
    return result;
  }
  try {
    result.watchedExpired = await expireQuietWatchedIncidents(
      env,
      now,
      watchConfig,
      watched.unrecorded
    );
  } catch (error) {
    result.watchedExpired = undefined;
    log.warn('platform-feedback-triage.watch-expiry-failed', {
      trigger,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return result;
}
