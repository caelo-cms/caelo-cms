// SPDX-License-Identifier: MPL-2.0

/** Bounded wire contract between an isolated plugin invocation and its host. */
import { z } from "zod";

export const SANDBOX_MESSAGE_BYTES = 1_048_576;

/**
 * UTF-16 code units of an answer's JSON text per `part` message (#1729).
 * JSON escaping grows a unit to at most 6 bytes (`\u0000`), so a part
 * stays below {@link SANDBOX_MESSAGE_BYTES} whatever the text holds.
 */
export const SANDBOX_PART_UNITS = 128 * 1024;
export const SANDBOX_CALL_LIMIT = 1024;

/**
 * SDK calls one batch operation may make (#1646): a backfill pages through
 * thousands of documents, each page a call. Its time is bounded by the
 * operation's `maxRunSeconds` instead.
 */
export const SANDBOX_BATCH_CALL_LIMIT = 200_000;

/**
 * SDK calls one background run (a worker, a journal batch, a rebuild chunk)
 * may make (#1729): it pages through rows; its time budget bounds it.
 */
export const SANDBOX_BACKGROUND_CALL_LIMIT = 20_000;

/** Only these SDK calls may cross the process boundary. */
export const sandboxMethod = z.enum([
  "fonts.find",
  "fonts.inspect",
  "fonts.resolve",
  "fonts.readChunk",
  "images.transform",
  "images.describe",
  "images.edit",
  "images.get",
  "images.generate",
  "privateFiles.begin",
  "privateFiles.writeChunk",
  "privateFiles.commit",
  "privateFiles.stat",
  "privateFiles.readChunk",
  "privateFiles.remove",
  "siteMedia.find",
  "siteMedia.inspect",
  "siteMedia.readChunk",
  "adminQuery.insert",
  "adminQuery.list",
  "adminQuery.update",
  "adminQuery.updateMany",
  "adminQuery.compareAndSwap",
  "adminQuery.delete",
  // #1659 — private storage only: `query.upsert` does not exist.
  "adminQuery.upsert",
  // #1843 — bulk reads (byte-bounded pages the child pages through) and writes.
  "adminQuery.readAllPage",
  "adminQuery.readByKeysPage",
  "adminQuery.distinct",
  "adminQuery.insertMany",
  "adminQuery.upsertMany",
  "adminQuery.deleteMany",
  // Epic #1893 — drain a collect or both table's outside twin now.
  "adminQuery.collectNow",
  // #1843 — the plugin asks for its own content-feed full pass.
  "feed.requestFullPass",
  // #1729 — core operations through the cms_admin broker (§7.1).
  "cms.call",
  "query.insert",
  "query.list",
  "query.update",
  "query.updateMany",
  "query.delete",
  "query.compareAndSwap",
  "api.list",
  "api.get",
  "captcha.requireProof",
  "consentPurposes.list",
  // Epic #1644 — configuration (#1645) and collections (#1648).
  "config.get",
  "config.entity",
  "config.entities",
  "config.configured",
  "collections.upsert",
  "collections.delete",
  "collections.get",
  "collections.replace",
  "collections.query",
  "collections.getMany",
  "collections.setProfile",
  // #1655 — the declared tools of the plugin's own conversations.
  "chatTools.run",
  // #1729 — the install's AI under the plugin's caps (`ai_provider`), and
  // its reviewed mail templates (`email`).
  "ai.complete",
  "ai.generateObject",
  "email.queue",
  "email.unsubscribeLink",
  // Epic #1893 part C (#1735) — one of the plugin's declared `mails`, sent
  // by the host within the ledger's caps; never a free-form mail.
  "email.send",
]);

export const sandboxMessage = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("call"),
      id: z.number().int().nonnegative(),
      method: sandboxMethod,
      args: z.array(z.unknown()).max(4),
    })
    .strict(),
  // #1729 — an answer over one line arrives as `part`s of its JSON text,
  // then a `result` that says how many there were (render-points.ts).
  z.object({ kind: z.literal("part"), text: z.string() }).strict(),
  z
    .object({
      kind: z.literal("result"),
      value: z.unknown(),
      parts: z.number().int().positive().optional(),
    })
    .strict(),
  z.object({ kind: z.literal("error"), message: z.string().max(4000) }).strict(),
]);

/** Parse complete bounded lines without buffering an unbounded child stream. */
export async function* sandboxLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffered = "";
  let bytes = 0;
  for await (const chunk of stream) {
    // Check each segment before concatenating, including a child that never emits a newline.
    let start = 0;
    for (let index = 0; index <= chunk.length; index++) {
      if (index < chunk.length && chunk[index] !== 10) continue;
      const segment = chunk.subarray(start, index);
      bytes += segment.length;
      if (bytes > SANDBOX_MESSAGE_BYTES) throw new Error("SandboxMessageTooLarge");
      buffered += decoder.decode(segment, { stream: true });
      if (index < chunk.length) {
        buffered += decoder.decode();
        if (buffered) yield buffered;
        buffered = "";
        bytes = 0;
      }
      start = index + 1;
    }
  }
  buffered += decoder.decode();
  if (buffered) throw new Error("SandboxTruncatedMessage");
}
