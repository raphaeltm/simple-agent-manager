/**
 * A build-time setting that must be a positive whole number. Anything else (unset, empty, not a
 * number, zero, negative) gives the default, so a mistyped override cannot switch a limit off.
 */
export function positiveIntEnv(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}
