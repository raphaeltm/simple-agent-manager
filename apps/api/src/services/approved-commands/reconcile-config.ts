import type { Env } from '../../env';
import { parsePositiveInt } from '../../lib/route-helpers';

const DEFAULT_COMMAND_RECONCILE_INTERVAL_MS = 300_000;
export const commandReconcileInterval = (env: Env) =>
  parsePositiveInt(
    env.APPROVED_COMMAND_RECONCILE_INTERVAL_MS,
    DEFAULT_COMMAND_RECONCILE_INTERVAL_MS
  );
