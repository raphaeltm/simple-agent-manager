/**
 * Text-matching predicates for File Library queries.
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

/**
 * `column` starts with `prefix`, as an exact, case-sensitive range:
 * `prefix <= column < prefix-with-its-last-character-incremented`.
 *
 * Use this for folder paths. Unlike LIKE (case-insensitive for ASCII, and unable
 * to use the BINARY `(project_id, directory)` index), it matches folder names
 * exactly, the same way the folder tree does, and lets SQLite seek the index.
 */
export function startsWith(column: Column, prefix: string): SQL {
  const last = prefix.charCodeAt(prefix.length - 1);
  if (Number.isNaN(last)) throw new Error('startsWith requires a non-empty prefix');
  const upper = prefix.slice(0, -1) + String.fromCharCode(last + 1);
  return sql`(${column} >= ${prefix} AND ${column} < ${upper})`;
}
