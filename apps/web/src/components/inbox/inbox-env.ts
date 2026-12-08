/**
 * Read a numeric Vite env override for an inbox tunable: an integer at or above `min`, else the
 * default. One parser for every `VITE_INBOX_*` knob so they cannot drift apart.
 */
export function inboxEnvInt(value: string | undefined, fallback: number, min = 1): number {
  const parsed = Number(value ?? '');
  return value !== undefined && value.trim() !== '' && Number.isInteger(parsed) && parsed >= min
    ? parsed
    : fallback;
}
