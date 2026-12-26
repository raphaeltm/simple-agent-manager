/**
 * What SAM asked the agent before a sleep (`session_snapshots.sleep_question_json`). Kept apart
 * from `session-sleep-question.ts` so the writers that close a question need nothing else.
 */
import { eq, type SQL, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { maybeJsonRecord } from '../lib/runtime-validation';

export interface SleepQuestionRecord {
  askedAt: string;
  /** Until the chat sleeps or a person writes, SAM does not ask again: the next attempt sleeps. */
  open: boolean;
  /** Every file this chat's agent was asked about. It is not asked about the same file again. */
  paths: string[];
}

/** An unreadable record counts as an open question: SAM must rather sleep than ask forever. */
export function parseSleepQuestionRecord(
  value: string | null,
  chatSessionId: string
): SleepQuestionRecord | null {
  if (!value) return null;
  let record: Record<string, unknown> | undefined;
  try {
    record = maybeJsonRecord(JSON.parse(value)) ?? undefined;
  } catch {
    record = undefined;
  }
  if (!record) log.warn('session_sleep.question_record_unreadable', { chatSessionId });
  return {
    askedAt: typeof record?.askedAt === 'string' ? record.askedAt : '',
    open: record?.open !== false,
    paths: Array.isArray(record?.paths)
      ? record.paths.filter((path): path is string => typeof path === 'string')
      : [],
  };
}

/** Closes the question but remembers what was asked about. For an update of `session_snapshots`. */
export const CLOSED_SLEEP_QUESTION_SQL =
  "CASE WHEN json_valid(sleep_question_json) THEN json_set(sleep_question_json, '$.open', json('false')) ELSE NULL END";

export function closedSleepQuestionSql(): SQL {
  return sql.raw(CLOSED_SLEEP_QUESTION_SQL);
}

/** False once a person wrote or the chat slept: a question still in the queue is then outdated. */
export async function isSleepQuestionOpen(env: Env, chatSessionId: string): Promise<boolean> {
  const row = await drizzle(env.DATABASE, { schema })
    .select({ json: schema.sessionSnapshots.sleepQuestionJson })
    .from(schema.sessionSnapshots)
    .where(eq(schema.sessionSnapshots.chatSessionId, chatSessionId))
    .get();
  return parseSleepQuestionRecord(row?.json ?? null, chatSessionId)?.open === true;
}
