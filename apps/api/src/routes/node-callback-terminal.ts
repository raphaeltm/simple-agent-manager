import { log } from '../lib/logger';
import { errors } from '../middleware/error';

/** Answers a node callback for a node that is gone with a designed 410 (rule 34). */
export function rejectTerminalNodeCallback(
  nodeId: string,
  status: string | null | undefined,
  callback: string
): never {
  const observedStatus = status ?? 'missing';
  log.info('node_callback.terminal_resource', {
    nodeId,
    status: observedStatus,
    callback,
    action: 'terminal_gone',
  });
  throw errors.gone(`Node is ${observedStatus}; callback resource is gone`);
}
