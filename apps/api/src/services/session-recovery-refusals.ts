export type SessionRecoveryRefusalAction = 'retry' | 'report' | 'drop';

export interface SessionRecoveryRefusalClassification {
  action: SessionRecoveryRefusalAction;
  description: string;
}

/**
 * The recovery producer names the condition; this table names what a caller can
 * safely do about it (`.claude/rules/72`). Consumers branch on `action`, never
 * on reason strings.
 */
const SESSION_RECOVERY_REFUSALS: Record<string, SessionRecoveryRefusalClassification> = {
  session_recovery_start_failed_retryable: {
    action: 'retry',
    description:
      'SAM could not start the replacement runtime. The saved conversation is retained and SAM will retry within its wake budget.',
  },
  workspace_session_binding_unreleased: {
    action: 'retry',
    description:
      'A previous workspace still owns this conversation. SAM will retry when its runtime cleanup is confirmed.',
  },
  workspace_deletion_unconfirmed: {
    action: 'retry',
    description: 'The previous workspace is still being deleted. SAM will retry the wake shortly.',
  },
  session_recovery_placement_lookup_failed: {
    action: 'retry',
    description: 'SAM could not read placement state for the wake. It will retry shortly.',
  },
  session_recovery_placement_transient: {
    action: 'retry',
    description: 'Compute placement is temporarily unavailable. SAM will retry the wake shortly.',
  },
  archive_migration_in_progress: {
    action: 'retry',
    description: 'This conversation is moving storage locations. SAM will retry the wake shortly.',
  },
  archive_migration_fenced: {
    action: 'retry',
    description: 'This conversation is moving storage locations. SAM will retry the wake shortly.',
  },
  // A blocked provider-limit hold has no automatic wake: only the owner's Resume (which records
  // the wait as released first) may start one. Retry-class so nothing is reported as a failed
  // wake and no claim spends the wake budget; the chat shows the hold and its actions.
  provider_limit_blocked: {
    action: 'retry',
    description:
      'This conversation is paused by an AI provider usage limit and needs review before it can wake.',
  },
  stale_eviction_generation: {
    action: 'drop',
    description: 'This wake belongs to an older runtime generation and was dropped.',
  },
  container_runtime_wakes_in_place: {
    action: 'drop',
    description: 'This runtime wakes in place and does not use VM snapshot recovery.',
  },
  container_runtime_unavailable: {
    action: 'report',
    // Snapshot restore into a fresh Instant runtime is not built (`ensureSessionRecovery`
    // refuses cf-container), so tell the person how to continue rather than only what broke.
    description:
      'The sleeping container runtime is gone and cannot wake in place. Your message and this conversation are saved: fork this chat or start a new one to continue.',
  },
  // Its workspace ended without a sleep: there is no saved state to look for, and none was lost.
  never_slept: {
    action: 'report',
    description:
      'The workspace of this chat ended before it was put to sleep, so there is nothing to wake. Your message and this conversation are saved: fork this chat or start a new one to continue.',
  },
  sleeping_snapshot_missing: {
    action: 'report',
    description: 'SAM could not find the retained sleep snapshot for this conversation.',
  },
  snapshot_missing: {
    action: 'report',
    description: 'SAM could not find the retained sleep snapshot for this conversation.',
  },
  snapshot_expired: {
    action: 'report',
    description: 'The retained sleep snapshot has expired.',
  },
  snapshot_not_complete: {
    action: 'report',
    description: 'The retained sleep snapshot is not restorable.',
  },
  snapshot_not_wakeable: {
    action: 'report',
    description: 'The retained sleep snapshot is not wakeable.',
  },
  recovery_attempts_exhausted: {
    action: 'report',
    description: 'SAM spent the wake retry budget for this sleep snapshot.',
  },
  // The next message may wake the chat again; this one is not retried behind the person's back.
  own_machine_unavailable: {
    action: 'report',
    description:
      'Your own machine could not take this chat. Check that it is on and has room, then send your message again.',
  },
  session_archived: {
    action: 'report',
    description: 'This conversation has been archived and cannot be woken.',
  },
  source_task_not_wakeable: {
    action: 'report',
    description: 'The task that owns this durable wake is no longer wakeable.',
  },
  stored_resource_plan_invalid: {
    action: 'report',
    description: 'The stored resource requirements for this conversation are invalid.',
  },
  placement_unsatisfiable: {
    action: 'report',
    description: 'No configured compute option can satisfy the stored requirements for this wake.',
  },
  placement_credentials_missing: {
    action: 'report',
    description: 'Cloud provider credentials are missing for this wake.',
  },
  placement_catalog_refresh_unavailable: {
    action: 'report',
    description:
      'The selected compute catalog offerings are unavailable and no refresh is pending within its budget. Check the selected account and use Infrastructure Refresh before retrying.',
  },
  placement_sources_disabled: {
    action: 'report',
    description:
      'The compute accounts selected for this wake are disabled. Enable an account in infrastructure settings before retrying.',
  },
  placement_pool_empty: {
    action: 'report',
    description:
      'The compute pool for this wake has no selected machines. Add machines in infrastructure settings before retrying.',
  },
};

function classifyRecoveryStartFailed(reason: string): SessionRecoveryRefusalClassification | null {
  if (!reason.startsWith('recovery_start_failed:')) return null;
  const detail = reason.slice('recovery_start_failed:'.length).trim();
  return {
    action: 'report',
    description: detail
      ? `SAM could not start the replacement runtime: ${detail}`
      : 'SAM could not start the replacement runtime.',
  };
}

export function classifySessionRecoveryRefusal(
  reason: string
): SessionRecoveryRefusalClassification {
  return (
    SESSION_RECOVERY_REFUSALS[reason] ??
    classifyRecoveryStartFailed(reason) ?? {
      action: 'report',
      description: `SAM could not wake this conversation (${reason}).`,
    }
  );
}

export function isTransientSessionRecoveryRefusal(reason: string): boolean {
  return classifySessionRecoveryRefusal(reason).action === 'retry';
}
