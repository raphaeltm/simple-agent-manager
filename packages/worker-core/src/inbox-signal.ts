/**
 * Tell people's open tabs that their inbox changed: an `inbox.changed` frame on each person's
 * notification socket (the per-user NotificationService Durable Object in `apps/api`), after
 * which the tab reads its inbox again. The one sender for every caller that changes an inbox
 * without a notification announcing it: the API's operations port and the ProjectData DO.
 */
import { createModuleLogger } from './logger';

const log = createModuleLogger('inbox_signal');

/** What the NotificationService exposes for this; the class `implements` it, so a rename fails to compile. */
export interface InboxSignalTarget {
  signalInboxChanged(projectId: string | null): Promise<void>;
}

/**
 * One RPC per distinct person. No storage; a person with no open tab costs one short invocation.
 * Never throws: the change is already stored, and a missed signal is caught by the next focus
 * or reconnect read.
 */
export async function signalInboxChanged(
  namespace: DurableObjectNamespace | undefined,
  userIds: Iterable<string | null | undefined>,
  projectId: string | null
): Promise<void> {
  if (!namespace) return;
  const people = [...new Set(userIds)].filter(
    (id): id is string => typeof id === 'string' && id.length > 0
  );
  await Promise.all(
    people.map(async (userId) => {
      try {
        // The binding is untyped where this runs; `InboxSignalTarget` is the checked contract.
        const stub = namespace.get(namespace.idFromName(userId)) as unknown as InboxSignalTarget;
        await stub.signalInboxChanged(projectId);
      } catch (error) {
        log.warn('inbox_signal_failed', {
          userId,
          projectId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })
  );
}
