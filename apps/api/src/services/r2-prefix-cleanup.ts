/** Deleting everything a project owns under one R2 prefix, a page at a time. */

export interface R2PrefixCleanupStats {
  prefix: string;
  listedObjects: number;
  deletedObjects: number;
}

/**
 * List and delete every object under `prefix`. `label` names the prefix in errors
 * ("project library"). The caller builds the prefix from validated ids and ends it with `/`.
 */
export async function deleteR2ObjectsUnderPrefix(
  r2: R2Bucket,
  prefix: string,
  batchSize: number,
  label: string
): Promise<R2PrefixCleanupStats> {
  const stats: R2PrefixCleanupStats = { prefix, listedObjects: 0, deletedObjects: 0 };
  let cursor: string | undefined;

  do {
    const page = await r2.list({ prefix, cursor, limit: batchSize });
    const keys = page.objects.map((object) => object.key);
    stats.listedObjects += keys.length;

    // Defence in depth: never trust a storage adapter that returns keys outside the
    // requested tenant prefix. Abort before deleting any key from that page.
    if (keys.some((key) => !key.startsWith(prefix))) {
      throw new Error(`R2 returned an object outside the requested ${label} prefix`);
    }

    if (keys.length > 0) {
      await r2.delete(keys);
      stats.deletedObjects += keys.length;
    }

    if (page.truncated && !page.cursor) {
      throw new Error(`R2 returned a truncated ${label} listing without a cursor`);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  return stats;
}
