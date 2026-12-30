import { createModuleLogger, serializeError } from '@simple-agent-manager/worker-core';

import type { DurabilityFoundationHooks } from './durability-foundation';
import { resolveDurableExecutionConfig } from './durable-execution-config';
import { syncInboxReplyDeliveryVisibility } from './inbox-reply-delivery-visibility';
import * as mailbox from './mailbox';
import { projectDataPorts } from './ports';
import * as delivery from './prompt-delivery';
import { runPromptDeliveryClaim } from './prompt-delivery-runner';
import { isProviderLimitHoldExpiry } from './provider-limit-delivery-hold';
import type { Env } from './types';
import { raiseSessionWakeFailure, showUndeliveredMessage } from './wake-failure';

const log = createModuleLogger('project_data.durability_foundation');

export function processPromptDeliveryAlarm(
  sql: SqlStorage,
  env: Env,
  hooks: DurabilityFoundationHooks
): void {
  try {
    const config = resolveDurableExecutionConfig(env);
    if (!config.deliveryEnabled) return;
    const now = Date.now();
    const retiredIds: string[] = [];
    const expired = hooks.transactionSync(() =>
      delivery.expireDuePromptDeliveries(sql, config, now, (id) => retiredIds.push(id))
    );
    for (const id of retiredIds) {
      const message = mailbox.getMessage(sql, id);
      if (message)
        hooks.broadcastEvent(
          'mailbox.delivery_updated',
          {
            messageId: message.id,
            promptMessageId: message.promptMessageId,
            deliveryIntent: message.deliveryIntent,
            deliveryState: message.deliveryState,
          },
          message.targetSessionId
        );
    }
    if (retiredIds.length > 0)
      hooks.waitUntil(syncInboxReplyDeliveryVisibility(sql, env, hooks.getProjectId(), retiredIds));
    if (expired.expiredWakeFailures.length > 0) {
      // Filing the inbox item is a D1 write, so it runs after this synchronous alarm step.
      hooks.waitUntil(
        (async () => {
          // One raise per chat: several deliveries expiring together are one visible failure,
          // and each costs several D1 round trips. Each chat is isolated, so one throw cannot
          // cost the others their signal (these deliveries are already expired; nothing retries).
          const seen = new Set<string>();
          for (const wakeFailure of expired.expiredWakeFailures) {
            if (seen.has(wakeFailure.targetSessionId)) continue;
            try {
              // A chat held by a provider usage limit cannot wake until the hold ends. A delivery
              // that is not a person's message expires there on its own deadline (an event batch,
              // a schedule, a parent wake): that is the hold, which the chat already shows, not a
              // failed wake. A person's message is kept for the hold
              // (`provider-limit-delivery-hold.ts`), so one that expires anyway is really lost
              // (its hold lookup failed, or the hold outlived the saved snapshot) and is always
              // reported. A failed lookup reports too.
              if (
                wakeFailure.senderType !== 'human' &&
                (await isProviderLimitHoldExpiry(
                  env.DATABASE,
                  hooks.getProjectId(),
                  wakeFailure.targetSessionId
                ))
              ) {
                log.info('alarm.wake_failure_suppressed_provider_limit_hold', {
                  sessionId: wakeFailure.targetSessionId,
                  deliveryId: wakeFailure.deliveryId,
                  reason: wakeFailure.terminalReason,
                });
                continue;
              }
              seen.add(wakeFailure.targetSessionId);
              if (wakeFailure.awake) {
                showUndeliveredMessage(sql, wakeFailure, hooks.broadcastEvent);
                continue;
              }
              await raiseSessionWakeFailure(
                sql,
                env,
                hooks.getProjectId(),
                {
                  sessionId: wakeFailure.targetSessionId,
                  taskId: wakeFailure.sourceTaskId,
                  deliveryId: wakeFailure.deliveryId,
                  reason: wakeFailure.terminalReason,
                  detail:
                    wakeFailure.lastError ??
                    'SAM retried the wake until the delivery expired, but the session did not wake.',
                },
                hooks.broadcastEvent
              );
            } catch (error) {
              log.error('alarm.wake_failure_failed', {
                sessionId: wakeFailure.targetSessionId,
                deliveryId: wakeFailure.deliveryId,
                ...serializeError(error),
              });
            }
          }
          hooks.scheduleSummarySync();
        })().catch((error) => {
          log.error('alarm.wake_failure_failed', serializeError(error));
        })
      );
    }
    const claims = hooks.transactionSync(() => delivery.claimDuePromptDeliveries(sql, config, now));
    const adapter = projectDataPorts().runtime.createPromptDeliveryAdapter(env);
    for (const claim of claims) {
      hooks.waitUntil(
        runPromptDeliveryClaim(sql, env, config, claim, adapter, {
          projectId: hooks.getProjectId(),
          recalculateAlarm: hooks.recalculateAlarm,
          broadcastEvent: hooks.broadcastEvent,
          armIdleCleanup: hooks.armIdleCleanup,
          nudgeDeliveries: hooks.nudgeDeliveries,
          scheduleSummarySync: hooks.scheduleSummarySync,
        }).catch((error) => {
          log.error('alarm.prompt_delivery_claim_failed', {
            messageId: claim.message.id,
            attemptId: claim.attemptId,
            ...serializeError(error),
          });
        })
      );
    }
  } catch (error) {
    log.error('alarm.prompt_delivery_failed_closed', serializeError(error));
  }
}
