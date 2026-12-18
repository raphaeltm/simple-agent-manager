// The coordinator's one Durable Object alarm serves two schedules: the internal repo routine
// (repo-sync.ts, daily or every few minutes during a fill) and the job watch (job-watch.ts, every
// JOB_WATCH_SECONDS while a job is unsettled). The repo routine runs only when its own time
// (`repoAlarmAt`) has come, so a job watch firing every 30 s does not probe Artifacts each time.
import { positive } from './html';
import type { ServiceContext, ServiceStorage } from './types';

export const REPO_ALARM_KEY = 'repoAlarmAt';
const DEFAULT_JOB_WATCH_SECONDS = 30;

export function jobWatchMs(service: ServiceContext): number {
  return (
    Math.max(5, positive(service.env.JOB_WATCH_SECONDS, DEFAULT_JOB_WATCH_SECONDS, 300)) * 1000
  );
}

/** Moves the alarm to `at` unless it already fires sooner. */
export async function bringAlarmForward(storage: ServiceStorage, at: number): Promise<void> {
  if (!storage.getAlarm || !storage.setAlarm) return;
  const alarm = await storage.getAlarm();
  if (alarm === null || alarm > at) await storage.setAlarm(at);
}

/** Runs the internal repo routine at `at` at the latest. */
export async function scheduleRepo(service: ServiceContext, at: number): Promise<void> {
  const storage = service.state.storage;
  const due = await storage.get<number>(REPO_ALARM_KEY);
  if (due === undefined || due > at) await storage.put(REPO_ALARM_KEY, at);
  await bringAlarmForward(storage, at);
}

/** Checks the requested job within JOB_WATCH_SECONDS. */
export async function armJobWatch(service: ServiceContext): Promise<void> {
  if (!service.env.INSTALLATION_CONFIG) return;
  await bringAlarmForward(service.state.storage, Date.now() + jobWatchMs(service));
}
