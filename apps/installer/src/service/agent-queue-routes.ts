// The agent API's queue routes (agent-api.ts): reserve, status and release (agent-queue.ts).
//
//   POST /api/agent/queue/reserve {taskId?, label?}  200, with `reservation`:
//        "reserved" | "renewed" | "holds"; 409 QUEUE_FULL when the queue is at its length limit,
//        409 QUEUE_USER_LIMIT when the caller's user already holds its share of places
//   GET  /api/agent/queue                            200
//   POST /api/agent/queue/release {}                 200, with `released`: "holder" | "queue" | "nothing"
//
// Every answer carries the same view (agent-queue.ts, queueView): the holder, the queue with
// estimated turns, and `you` (holds, mayDeploy, position, turnStarts, turnEnds).
import { type Outcome, refused } from './agent-outcome';
import {
  displayFields,
  type QueueIdentity,
  queueTiming,
  queueView,
  readQueue,
  release,
  reserve,
  writeQueue,
} from './agent-queue';
import type { ServiceContext } from './types';

export type QueueAction = 'queue-reserve' | 'queue-status' | 'queue-release';

export async function agentQueue(
  service: ServiceContext,
  action: QueueAction,
  body: Record<string, unknown>,
  identity: QueueIdentity
): Promise<Outcome> {
  const timing = queueTiming(service.env);
  const fields = displayFields(body, action === 'queue-reserve' ? ['taskId', 'label'] : []);
  if (typeof fields === 'string') return refused(400, 'INVALID_BODY', fields);
  const now = Date.now();
  const state = await readQueue(service, now);
  let extra: Record<string, unknown> = {};
  let failure: Outcome | null = null;
  if (action === 'queue-reserve') {
    // A supplied task ID is a display label; the verified task ID in the token wins.
    const result = reserve(
      state,
      {
        ...identity,
        ...(fields.taskId && !identity.taskId ? { taskId: fields.taskId } : {}),
        ...(fields.label ? { label: fields.label } : {}),
      },
      now,
      timing
    );
    if (result === 'full')
      failure = refused(
        409,
        'QUEUE_FULL',
        `The queue holds ${timing.maxEntries} entries; retry later`
      );
    else if (result === 'user-full')
      failure = refused(
        409,
        'QUEUE_USER_LIMIT',
        `This user already holds ${timing.maxEntriesPerUser} places in the queue; release one first`
      );
    else extra = { reservation: result };
  } else if (action === 'queue-release')
    extra = { released: release(state, identity.key, now, timing) };
  const view = queueView(state, identity.key, now, timing);
  // Written on every call: expiries, missed turns and promised turn ends are state too.
  await writeQueue(service, state);
  if (failure) return { ...failure, body: { ...failure.body, queue: view } };
  return { status: 200, body: { ...extra, queue: view } };
}
