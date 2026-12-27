import { type drizzle } from 'drizzle-orm/d1';

import type * as schema from '../db/schema';

export type Db = ReturnType<typeof drizzle<typeof schema>>;

export class SourceTaskNotWakeableError extends Error {
  constructor() {
    super('source task is no longer wakeable');
    this.name = 'SourceTaskNotWakeableError';
  }
}
