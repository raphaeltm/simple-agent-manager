import {
  newProviderLimitWait,
  parseProviderLimitWait,
  PROVIDER_LIMIT_POLICY,
} from '@simple-agent-manager/scheduler-core';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../db/schema';
import { getCredentialEncryptionKey } from '../../lib/secrets';
import { getSelectedAgentCredentialReference } from '../../routes/credentials';
import { resolveProfileCredentialContext } from '../../services/composable-credentials/profile-context';
import { credentialLimitReferenceKey } from '../../services/credential-limit-events/values';
import * as projectData from '../../services/project-data';
import { presentBlockedProviderLimitWait } from '../../services/provider-limit-recovery';
import { resolveProviderLimitResetWindowTolerance } from '../../services/provider-limit-settings';
import { rejectedProviderWindow } from '../../services/provider-limit-window';
import type { TaskRunnerContext, TaskRunnerState } from './types';

/** Admission holds the runner's existing alarm before provisioning. No provider
 * request, model change, credential write or alternate selection is made here. */
export async function holdTaskForProviderLimit(
  state: TaskRunnerState,
  rc: TaskRunnerContext
): Promise<boolean> {
  if (
    state.currentStep !== 'node_selection' &&
    (state.currentStep !== 'agent_session' || state.stepResults.agentStarted)
  )
    return false;
  const now = Date.now();
  const recentCutoff = now - PROVIDER_LIMIT_POLICY.recentRejectionMs;
  // One round trip for the task row and the three negative-path markers. Each EXISTS is
  // the same bounded predicate the separate reads used; on the common path (no wait, no
  // rejection anywhere) all four ran anyway, so merging them changes no decision.
  // The LEFT JOIN keeps a result row when the task row is absent, as the separate reads did.
  const row = await rc.env.DATABASE.prepare(
    `SELECT t.provider_limit_wait_json, t.agent_profile_hint, t.skill_id, t.agent_configuration_id,
      EXISTS(SELECT 1 FROM credential_limit_windows
        WHERE project_id = ? AND status = 'rejected' AND (resets_at > ? OR (resets_at IS NULL AND observed_at >= ?))) AS project_rejected,
      EXISTS(SELECT 1 FROM credential_limit_windows
        WHERE status = 'rejected' AND (resets_at > ? OR (resets_at IS NULL AND observed_at >= ?))) AS global_rejected,
      EXISTS(SELECT 1 FROM tasks
        WHERE admission_state IN ('provider_limit_waiting','provider_limit_blocked')
        AND status IN ('queued','delegated','in_progress','sleeping')
        AND json_extract(CASE WHEN json_valid(provider_limit_wait_json) THEN provider_limit_wait_json ELSE '{}' END,'$.origin') = 'callback') AS callback_intent
    FROM (SELECT 1) AS anchor LEFT JOIN tasks t ON t.id = ?`
  )
    .bind(state.projectId, now, recentCutoff, now, recentCutoff, state.taskId)
    .first<{
      provider_limit_wait_json: string | null;
      agent_profile_hint: string | null;
      skill_id: string | null;
      agent_configuration_id: string | null;
      project_rejected: number;
      global_rejected: number;
      callback_intent: number;
    }>();
  const previous = parseProviderLimitWait(row?.provider_limit_wait_json);
  const ownerResumed =
    previous?.phase === 'released' &&
    previous.scheduleKey.startsWith(`provider-limit:${state.taskId}:resume:`);
  if (row?.provider_limit_wait_json && !previous) {
    await rc.assertRecoveryAuthority(state);
    await rc.env.DATABASE.prepare(
      "UPDATE tasks SET admission_state='provider_limit_blocked',admission_reason=?,admission_next_retry_at=NULL WHERE id=? AND provider_limit_wait_json IS ?"
    )
      .bind(
        'Blocked: provider recovery metadata is unavailable; review before resuming.',
        state.taskId,
        row.provider_limit_wait_json
      )
      .run();
    await rc.ctx.storage.deleteAlarm();
    return true;
  }
  // Cheap indexed/project-bounded negative path avoids resolving/decrypting
  // credentials for normal dispatches without recent provider rejection. Shared
  // credentials can reject in another project, hence the global marker too.
  if (!previous && !row?.project_rejected && !row?.global_rejected && !row?.callback_intent) {
    return false;
  }

  // Same credential context as the agent-key callback, so admission checks the limit
  // of the account the run will actually start on (a run account or profile pin included).
  const db = drizzle(rc.env.DATABASE, { schema });
  const profile = await resolveProfileCredentialContext(db, {
    userId: state.userId,
    projectId: state.projectId,
    profileId: row?.agent_profile_hint ?? state.config.agentProfileHint,
    skillId: row?.skill_id ?? null,
    runConfigurationId: row?.agent_configuration_id ?? null,
  });
  const reference = await getSelectedAgentCredentialReference(
    db,
    state.userId,
    state.config.agentType || rc.env.DEFAULT_TASK_AGENT_TYPE || 'opencode',
    getCredentialEncryptionKey(rc.env),
    state.projectId,
    profile
  );
  const key = reference ? await credentialLimitReferenceKey(reference) : null;
  // The owner chose to start despite the hold (startProviderLimitTaskAnyway), typically to
  // spend extra credits the subscription window doesn't show (automatic fix tracked in idea
  // 01M73WJGGD2TZP6XDFHJJWHD33). It covers only the exact, non-null credential it was granted
  // for: any other selection falls through to the checks below and blocks for review. A real
  // provider rejection later builds a fresh wait without the override and parks as usual.
  const approval = previous?.ownerOverride;
  const approvalScopeChanged =
    approval?.expiresAt !== undefined &&
    (approval.expiresAt <= now ||
      approval.profileId !== (row?.agent_profile_hint ?? null) ||
      approval.skillId !== (row?.skill_id ?? null) ||
      (approval.runConfigurationId ?? null) !== (row?.agent_configuration_id ?? null) ||
      approval.agentType !==
        (state.config.agentType || rc.env.DEFAULT_TASK_AGENT_TYPE || 'opencode') ||
      (approval.profileId !== null && profile?.profileId !== approval.profileId) ||
      (profile !== null && profile.agentType !== null && profile.agentType !== approval.agentType));
  if (
    key !== null &&
    previous?.phase === 'released' &&
    approval?.credentialKey === key &&
    !approvalScopeChanged
  )
    return false;
  const window = await rejectedProviderWindow(rc.env, reference, now);
  let wait = previous;
  if (
    previous &&
    (approvalScopeChanged ||
      (!ownerResumed && previous.credentialKey && previous.credentialKey !== key))
  ) {
    wait = {
      ...previous,
      phase: 'blocked',
      reason: approvalScopeChanged
        ? 'Blocked: provider resume approval expired or the selected profile changed; review before resuming.'
        : 'Blocked: selected provider credential changed; review before resuming.', // A blocked wait needs fresh review; an earlier start-anyway must not carry over.
      ownerOverride: undefined,
    };
  } else if (previous?.phase === 'blocked') {
    await presentBlockedProviderLimitWait(
      rc.env,
      {
        id: state.taskId,
        projectId: state.projectId,
        chatSessionId: state.config.chatSessionId ?? null,
        workspaceId: state.stepResults.workspaceId,
      },
      previous
    );
    await rc.ctx.storage.deleteAlarm();
    return true; // no automatic retries once blocked
  } else if (previous?.phase === 'waiting' && previous.deadlineAt < now) {
    wait = {
      ...previous,
      phase: 'blocked',
      reason:
        'Blocked: provider limit wake deadline expired. Review retained work before resuming.', // A blocked wait needs fresh review; an earlier start-anyway must not carry over.
      ownerOverride: undefined,
    };
  } else if (previous?.phase === 'waiting' && previous.nextRetryAt > now) {
    // Every other branch writes through a compare-and-set; this one only re-arms. Re-read
    // first: an owner start-anyway or resume that landed during the awaits above has already
    // nudged this runner, and re-arming the old far-future retry would overwrite that nudge.
    const current = await rc.env.DATABASE.prepare(
      'SELECT provider_limit_wait_json FROM tasks WHERE id = ?'
    )
      .bind(state.taskId)
      .first<{ provider_limit_wait_json: string | null }>();
    if ((current?.provider_limit_wait_json ?? null) !== (row?.provider_limit_wait_json ?? null)) {
      await rc.ctx.storage.setAlarm(now);
      return true;
    }
    await rc.ctx.storage.setAlarm(previous.nextRetryAt);
    return true;
  } else if (!window) {
    if (previous && (previous.phase !== 'released' || ownerResumed)) {
      await rc.assertRecoveryAuthority(state);
      // The queued watchdog measures runnable orchestration time. A deliberate
      // provider wait is outside that interval; release starts a fresh clock.
      // Its terminal CAS also checks this timestamp, fencing an earlier scan.
      const released = await rc.env.DATABASE.prepare(
        `UPDATE tasks SET provider_limit_wait_json = ?, admission_state = NULL, admission_reason = NULL, admission_next_retry_at = NULL, updated_at = ?
         WHERE id = ? AND provider_limit_wait_json IS ?`
      )
        .bind(
          ownerResumed && key === null
            ? null
            : JSON.stringify({
                ...previous,
                phase: 'released',
                ...(ownerResumed
                  ? {
                      credentialKey: key,
                      scheduleKey: `provider-limit:${state.taskId}:${crypto.randomUUID()}`,
                    }
                  : {}),
              }),
          new Date(now).toISOString(),
          state.taskId,
          row?.provider_limit_wait_json ?? null
        )
        .run();
      if ((released.meta.changes ?? 0) === 0) {
        await rc.ctx.storage.setAlarm(now + PROVIDER_LIMIT_POLICY.resetGraceMs);
        return true;
      }
    }
    return false;
  } else {
    wait = newProviderLimitWait({
      taskId: state.taskId,
      origin: 'admission',
      resetWindowToleranceMs: await resolveProviderLimitResetWindowTolerance(rc.env),
      incidentId: `admission:${state.taskId}:${window.observedAt}`,
      credentialKey: key,
      previous: ownerResumed ? null : previous,
      now,
      resetsAt: window.resetsAt,
    });
  }
  if (!wait) return false;
  if (state.currentStep === 'agent_session' && wait.phase === 'waiting') {
    wait = {
      ...wait,
      reason: `Blocked before provider prompt: ${wait.reason} Existing runtime remains allocated until this retry; the normal compute ceiling applies.`,
    };
  }
  await rc.assertRecoveryAuthority(state);
  const persisted = await rc.env.DATABASE.prepare(
    `UPDATE tasks SET provider_limit_wait_json = ?, admission_state = ?, admission_reason = ?, admission_next_retry_at = ?, updated_at = ?
      WHERE id = ? AND status IN ('queued','delegated') AND provider_limit_wait_json IS ?`
  )
    .bind(
      JSON.stringify(wait),
      `provider_limit_${wait.phase}`,
      wait.reason,
      wait.phase === 'waiting' ? new Date(wait.nextRetryAt).toISOString() : null,
      new Date(now).toISOString(),
      state.taskId,
      row?.provider_limit_wait_json ?? null
    )
    .run();
  if ((persisted.meta.changes ?? 0) === 0) {
    await rc.ctx.storage.setAlarm(now + PROVIDER_LIMIT_POLICY.resetGraceMs);
    return true;
  }
  if (state.config.chatSessionId)
    await projectData.persistMessage(
      rc.env,
      state.projectId,
      state.config.chatSessionId,
      'system',
      wait.reason,
      null,
      `${wait.scheduleKey}:notice`
    );
  if (wait.phase === 'waiting') await rc.ctx.storage.setAlarm(wait.nextRetryAt);
  else {
    await presentBlockedProviderLimitWait(
      rc.env,
      {
        id: state.taskId,
        projectId: state.projectId,
        chatSessionId: state.config.chatSessionId ?? null,
        workspaceId: state.stepResults.workspaceId,
      },
      wait
    );
    await rc.ctx.storage.deleteAlarm();
  }
  return true;
}
