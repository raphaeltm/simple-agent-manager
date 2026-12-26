/**
 * What SAM asked the agent before a sleep (`session_snapshots.sleep_question_json`). Kept apart
 * from `session-sleep-question.ts` so the writers that close a question need nothing else.
 */
import { type SQL, sql } from 'drizzle-orm';

import * as schema from '../db/schema';
import { maybeJsonRecord } from '../lib/runtime-validation';

export interface SleepQuestionRecord {
  askedAt: string;
  /** Until the chat sleeps or a person writes, SAM does not ask again: the next attempt sleeps. */
  open: boolean;
  /** Every file this chat's agent was asked about. It is not asked about the same file again. */
  paths: string[];
}

/** An unreadable record counts as an open question: SAM must rather sleep than ask forever. */
export function parseSleepQuestionRecord(value: string | null): SleepQuestionRecord | null {
  if (!value) return null;
  let record: Record<string, unknown> | undefined;
  try {
    record = maybeJsonRecord(JSON.parse(value)) ?? undefined;
  } catch {
    record = undefined;
  }
  return {
    askedAt: typeof record?.askedAt === 'string' ? record.askedAt : '',
    open: record?.open !== false,
    paths: Array.isArray(record?.paths)
      ? record.paths.filter((path): path is string => typeof path === 'string')
      : [],
  };
}

/** Closes the question but remembers what was asked about. */
export function closedSleepQuestionSql(): SQL {
  const column = schema.sessionSnapshots.sleepQuestionJson;
  return sql`CASE WHEN json_valid(${column}) THEN json_set(${column}, '$.open', json('false')) ELSE NULL END`;
}
