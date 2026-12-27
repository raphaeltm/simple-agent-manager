/**
 * Await every promise, then rethrow a rejection. Unlike `Promise.all`, no sibling is still
 * running when the caller's error path begins. A permanent failure (`permanent: true`, which
 * includes a revoked recovery authority) wins over a transient one, so the step fails at once
 * instead of retrying into the same permanent error.
 */
export async function settleAll(work: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(work);
  const failures = results
    .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    .map((r) => r.reason as unknown);
  if (failures.length === 0) return;
  throw failures.find(isPermanentFailure) ?? failures[0];
}

function isPermanentFailure(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { permanent?: unknown }).permanent === true
  );
}
