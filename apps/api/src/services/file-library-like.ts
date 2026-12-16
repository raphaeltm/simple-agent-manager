/**
 * LIKE predicates for File Library queries.
 *
 * SQLite (and D1) have no default LIKE escape character, so an escaped `\_` only
 * matches a literal backslash followed by an underscore. Every pattern built from
 * user or stored text must be escaped AND carry `ESCAPE '\'`, or `_` in a folder
 * name or search term silently matches nothing.
 */

import { escapeSearchQueryForLike } from '@simple-agent-manager/worker-core';
import { type Column, type SQL, sql } from 'drizzle-orm';

/** `column` starts with `prefix`, treating `%`, `_` and `\` in it literally. */
export function likePrefix(column: Column, prefix: string): SQL {
  return sql`${column} LIKE ${`${escapeSearchQueryForLike(prefix)}%`} ESCAPE '\\'`;
}

/** `column` does not start with `prefix`, treating `%`, `_` and `\` in it literally. */
export function notLikePrefix(column: Column, prefix: string): SQL {
  return sql`${column} NOT LIKE ${`${escapeSearchQueryForLike(prefix)}%`} ESCAPE '\\'`;
}

/** `column` contains `text`, treating `%`, `_` and `\` in it literally. */
export function likeContains(column: Column, text: string): SQL {
  return sql`${column} LIKE ${`%${escapeSearchQueryForLike(text)}%`} ESCAPE '\\'`;
}
