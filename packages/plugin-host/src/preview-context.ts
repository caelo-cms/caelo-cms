// SPDX-License-Identifier: MPL-2.0

import type { PluginContext, PluginContextTier1, PluginQuery } from "@caelo-cms/plugin-sdk";

/** Preview GETs cannot mutate storage, call another operation, or spend provider credits. */
export function previewContext(ctx: PluginContext | PluginContextTier1): PluginContextTier1 {
  const forbidden = async (): Promise<never> => {
    throw new Error("PluginPreviewReadOnly");
  };
  const query = (handle: PluginQuery): PluginQuery =>
    Object.freeze({
      list: handle.list.bind(handle),
      insert: forbidden,
      update: forbidden,
      updateMany: forbidden,
      compareAndSwap: forbidden,
      delete: forbidden,
    });
  const author = ctx as PluginContextTier1;
  const adminQuery = author.adminQuery;
  return Object.freeze({
    query: query(ctx.query),
    api: Object.freeze({ list: forbidden, get: forbidden }),
    captcha: Object.freeze({ requireProof: forbidden }),
    theme: ctx.theme,
    visitor: ctx.visitor,
    ...(author.fonts ? { fonts: author.fonts } : {}),
    invocation: ctx.invocation,
    ...(author.privateFiles
      ? {
          privateFiles: Object.freeze({
            stat: author.privateFiles.stat.bind(author.privateFiles),
            readChunk: author.privateFiles.readChunk.bind(author.privateFiles),
            begin: forbidden,
            writeChunk: forbidden,
            commit: forbidden,
            remove: forbidden,
          }),
        }
      : {}),
    ...(adminQuery
      ? {
          adminQuery: Object.freeze({
            ...query(adminQuery),
            // Reads pass through, called on the host handle when used.
            readAll: ((...a) => adminQuery.readAll(...a)) as typeof adminQuery.readAll,
            readByKeys: ((...a) => adminQuery.readByKeys(...a)) as typeof adminQuery.readByKeys,
            distinct: ((...a) => adminQuery.distinct(...a)) as typeof adminQuery.distinct,
            upsert: forbidden,
            insertMany: forbidden,
            upsertMany: forbidden,
            deleteMany: forbidden,
            collectNow: forbidden,
          }),
        }
      : {}),
  });
}
