/**
 * When the debounced session summary sync (`ProjectData.scheduleSummarySync`) runs.
 *
 * Each write pushes the sync back by `DO_SUMMARY_SYNC_DEBOUNCE_MS` (5 s by default), but never
 * past `SUMMARY_SYNC_MAX_WAIT_DEBOUNCES` debounce periods after the first write still waiting
 * (15 s by default). Without that cap a project that keeps writing (an agent streaming flushes
 * about every 2 s) postponed the sync indefinitely, and with it the D1 index the inbox and the
 * chat sidebar read: a permission request in one chat stayed out of the inbox while another chat
 * in the project streamed.
 *
 * Throughput: a quiet project syncs once per burst, as before; a project writing continuously
 * syncs at most once per cap (4 a minute at the defaults), each a delta of the sessions that
 * changed.
 */
const DEFAULT_SUMMARY_SYNC_DEBOUNCE_MS = 5_000;
const SUMMARY_SYNC_MAX_WAIT_DEBOUNCES = 3;

function summarySyncDebounceMs(configured: string | undefined): number {
  const parsed = Number.parseInt(configured ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_SUMMARY_SYNC_DEBOUNCE_MS;
}

/** One per Durable Object instance: a trailing debounce with a maximum wait. */
export class SummarySyncScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** When the oldest write not yet synced was scheduled. */
  private pendingSince: number | null = null;

  constructor(private readonly run: () => Promise<void>) {}

  /** Call after every write the summary covers. `configured` is `DO_SUMMARY_SYNC_DEBOUNCE_MS`. */
  schedule(configured: string | undefined): void {
    const now = Date.now();
    this.pendingSince ??= now;
    const debounceMs = summarySyncDebounceMs(configured);
    const deadline = this.pendingSince + debounceMs * SUMMARY_SYNC_MAX_WAIT_DEBOUNCES;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        this.timer = null;
        // The sync reads after this, so a write arriving from here on waits for the next one.
        this.pendingSince = null;
        return this.run();
      },
      Math.max(0, Math.min(debounceMs, deadline - now))
    );
  }
}
