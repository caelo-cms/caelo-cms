// SPDX-License-Identifier: MPL-2.0

/**
 * Data imports (docs/data-imports.md) against real Postgres: the pipeline
 * (file, checks, pages, parents, idempotency, dry run, undo, a chat's
 * import), the rows core keeps and serves by release (`ctx.imports`), and
 * the core kind `redirects`.
 *
 * The `comments` kind is a fixture plugin's: its apply operation keeps the
 * rows it accepts in memory, so these cases test what core hands a plugin
 * and what core keeps. How imported rows of a plugin's own tables follow
 * the release (draft, Stage, Publish live, rollback, undo) is
 * data-imports-tables.integration.test.ts; the shipped comments plugin's
 * import is comments-format2.integration.test.ts (#1895).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type PluginImportKind, z } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext, MediaStorageAdapter } from "@caelo-cms/shared";
import { SQL } from "bun";
import { type ImportKind, pluginImportKind } from "../data-imports/kinds.js";
import { redirectsImportKind } from "../data-imports/kinds-redirects.js";
import { importsUnbuiltIn, mergeChatImports, stampImportsForRun } from "../data-imports/release.js";
import { type DataImportDeps, runDataImport, undoDataImport } from "../data-imports/run.js";
import { drainProjectionOnce, stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL) throw new Error("DB URLs required");

const P = "tdi";
const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: `${P}-system`,
};
const HUMAN: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-0000000d1001",
  actorKind: "human",
  requestId: `${P}-human`,
};
const PLUGIN_ID = "00000000-0000-0000-0000-0000000d1002";
/** The fixture plugin that owns the `comments` kind. */
const PLUGIN_SLUG = `${P}-guestbook`;

let adapter: DatabaseAdapter;
let staging: DatabaseAdapter;
let registry: OperationRegistry;
let pageId = "";
let targetId = "";
/** A second staging target (review of #1972: several staging targets). */
let otherTargetId = "";

/** A media store in memory: uploads never touch the disk here. */
const files = new Map<string, Uint8Array>();
const storage: MediaStorageAdapter = {
  put: async (key, body) => {
    files.set(key, body);
  },
  get: async (key) => {
    const b = files.get(key);
    if (!b) throw new Error(`no object ${key}`);
    return b;
  },
  size: async (key) => files.get(key)?.byteLength ?? 0,
  openStream: async () => {
    throw new Error("not used");
  },
  delete: async (key) => {
    files.delete(key);
  },
  exists: async (key) => files.has(key),
  totalSizeBytes: async () => 0,
};

async function admin<T>(fn: (tx: SQL) => Promise<T>, url = ADMIN_URL as string): Promise<T> {
  const conn = new SQL(url);
  try {
    return (await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await conn.end();
  }
}

/** A comment the fixture plugin accepted from an import, by row id. */
interface WrittenComment {
  readonly importId: string;
  readonly pageId: string;
  readonly parentId: string | null;
  readonly authorName: string;
  readonly content: string;
  readonly submittedAt: string;
}

/** What the fixture plugin keeps: the rows its apply accepted, until its remove drops them. */
const written = new Map<string, WrittenComment>();

/** The rows of `importId` the fixture plugin keeps. */
function writtenOf(importId: string | null | undefined): WrittenComment[] {
  return [...written.values()].filter((c) => c.importId === importId);
}

/** The fixture plugin's import kind: comments with their page, author, text and date. */
const COMMENTS_KIND: PluginImportKind = {
  kind: "comments",
  label: "Comments",
  description:
    "Approved comments of another site or comment system, each on the page it belongs to, with its author and original date; replies keep their parent.",
  sources: "WordPress: wp_comments. Disqus: its XML export.",
  release: "stage",
  parents: true,
  fields: {
    page: { type: "pageRef" },
    authorName: { type: "string", maxLength: 256 },
    content: { type: "text", maxLength: 50_000, description: "Plain text; no HTML." },
    submittedAt: { type: "datetime" },
  },
  apply: "apply_comment_import",
  remove: "remove_comment_import",
} as PluginImportKind;

/** Markup in imported text: shown as text, it would read as tags on the page. */
const MARKUP = /<\/?[a-z][a-z0-9]*(?:\s[^<>]*)?\/?>/i;

const applyImportInput = z.object({
  importId: z.string().uuid(),
  rows: z
    .array(
      z.object({
        rowId: z.string().uuid(),
        parentRowId: z.string().uuid().nullable(),
        pageId: z.string().uuid().nullable(),
        values: z.object({ authorName: z.string(), content: z.string(), submittedAt: z.string() }),
      }),
    )
    .max(500),
});

/** The fixture plugin's apply and remove operations. */
const COMMENTS_OPERATIONS: Record<string, (args: unknown) => unknown> = {
  apply_comment_import: async (args) => {
    const input = applyImportInput.parse(args);
    const refused: { rowId: string; detail: string }[] = [];
    for (const row of input.rows) {
      if (!row.pageId) {
        refused.push({ rowId: row.rowId, detail: "a comment needs its page" });
        continue;
      }
      if (MARKUP.test(row.values.content) || MARKUP.test(row.values.authorName)) {
        refused.push({
          rowId: row.rowId,
          detail: "the text holds HTML tags: convert it to plain text (keep line breaks)",
        });
        continue;
      }
      written.set(row.rowId, {
        importId: input.importId,
        pageId: row.pageId,
        parentId: row.parentRowId,
        authorName: row.values.authorName,
        content: row.values.content,
        submittedAt: row.values.submittedAt,
      });
    }
    return { refused };
  },
  remove_comment_import: async (args) => {
    const { importId } = z.object({ importId: z.string().uuid() }).parse(args);
    for (const c of writtenOf(importId)) {
      for (const [rowId, kept] of written) if (kept === c) written.delete(rowId);
    }
    return {};
  },
};

/** The comments kind as the host builds it, running the fixture's operations. */
function commentsKind(): ImportKind {
  return pluginImportKind(PLUGIN_SLUG, COMMENTS_KIND, async (opts) => {
    const op = COMMENTS_OPERATIONS[opts.operationName];
    if (!op) return { ok: false, error: { message: `no operation ${opts.operationName}` } };
    try {
      return { ok: true, value: await op(opts.args) };
    } catch (e) {
      return { ok: false, error: { message: e instanceof Error ? e.message : String(e) } };
    }
  });
}

function deps(): DataImportDeps {
  return {
    registry,
    adapter,
    storage: () => storage,
    kinds: () => [commentsKind(), redirectsImportKind],
  };
}

const CALLER = {
  ctx: HUMAN,
  invocation: { origin: "owner-panel" as const, actorId: HUMAN.actorId },
};

/** Store `text` as an upload, the way the upload routes do. */
async function upload(filename: string, text: string): Promise<string> {
  const key = `data-uploads/test/${crypto.randomUUID()}`;
  const bytes = new TextEncoder().encode(text);
  await storage.put(key, bytes, "application/octet-stream");
  const r = await execute(registry, adapter, HUMAN, "data_uploads.record", {
    filename,
    format: filename.endsWith(".csv") ? "csv" : "jsonl",
    byteSize: bytes.byteLength,
    sha256: "0".repeat(64),
    storageKey: key,
  });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return (r.value as { uploadId: string }).uploadId;
}

async function importOk(input: Parameters<typeof runDataImport>[2]) {
  const r = await runDataImport(deps(), CALLER, input);
  if (!r.ok) throw new Error(r.message);
  return r.report;
}

/** A finished deploy run started at `startedAt`, for the release pointers. */
async function run(startedAt: string, target = targetId): Promise<string> {
  return admin(async (tx) => {
    const [r] = (await tx`
      INSERT INTO deploy_runs (target_id, actor_id, status, started_at, finished_at)
      VALUES (${target}::uuid, ${SYSTEM.actorId}::uuid, 'succeeded', ${startedAt}::timestamptz, now())
      RETURNING id::text AS id`) as { id: string }[];
    const empty = JSON.stringify({
      version: 1,
      plugins: [],
      grants: [],
      pluginRows: [],
      projected: [],
    });
    await tx`INSERT INTO projection_releases (run_id, reason, state)
             VALUES (${r?.id}::uuid, 'stage', ${empty}::text::jsonb)`;
    return r?.id ?? "";
  });
}

async function point(env: "live" | "staging", runId: string): Promise<void> {
  await admin(async (tx) => {
    await tx`
      INSERT INTO projection_release_pointers (environment, run_id) VALUES (${env}, ${runId}::uuid)
      ON CONFLICT (environment) DO UPDATE SET run_id = EXCLUDED.run_id, pointed_at = now()`;
  });
  await drainProjectionOnce(adapter, staging);
}

async function stamp(runId: string): Promise<void> {
  await adapter.withAdminTransaction(SYSTEM, (tx) => stampImportsForRun(tx, runId));
}

/** What Publish live of the Stage `runId` would refuse (release.ts `importsUnbuiltIn`). */
async function unbuilt(runId: string): Promise<{ id: string; undo: boolean; heldBy: string }[]> {
  const rows = await adapter.withAdminTransaction(SYSTEM, (tx) => importsUnbuiltIn(tx, runId));
  return rows.map((r) => ({ id: r.id, undo: r.undo, heldBy: r.heldBy }));
}

/** The run ended at `at`. */
async function setFinished(runId: string, at: string): Promise<void> {
  await admin(
    (tx) => tx`UPDATE deploy_runs SET finished_at = ${at}::timestamptz WHERE id = ${runId}::uuid`,
  );
}

async function setStatus(runId: string, status: "failed" | "succeeded"): Promise<void> {
  await admin((tx) => tx`UPDATE deploy_runs SET status = ${status} WHERE id = ${runId}::uuid`);
}

/**
 * The authors of the page's imported comments as `view` shows them: the
 * rows core keeps (`data_imports.plugin_rows`, what `ctx.imports` serves the
 * plugin), for a build of `run`, a public database, or the draft.
 */
async function archived(
  view: { build: string } | "draft" | "live" | "staging" = "draft",
): Promise<string[]> {
  const r = await execute(
    registry,
    adapter,
    { ...SYSTEM, actorKind: "plugin", pluginId: PLUGIN_ID },
    "data_imports.plugin_rows",
    {
      kind: "comments",
      view: typeof view === "string" ? view : { buildRunId: view.build },
      pageIds: [pageId],
    },
  );
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return (r.value as { rows: { values: { authorName?: unknown } }[] }).rows
    .map((row) => String(row.values.authorName))
    .sort();
}

async function wipe(): Promise<void> {
  await admin(async (tx) => {
    await tx`DELETE FROM projection_release_pointers`;
    await tx`DELETE FROM data_imports`;
    await tx`DELETE FROM data_uploads`;
    await tx`DELETE FROM pending_redirects WHERE address LIKE ${`/${P}-%`}`;
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  staging = stagingPublicAdapter(STAGING_URL);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await admin(async (tx) => {
    await tx`INSERT INTO actors (id, kind, display_name) VALUES (${HUMAN.actorId}::uuid, 'human', 'Importer')
             ON CONFLICT DO NOTHING`;
    await tx`INSERT INTO plugins (id, slug, version, tier, manifest_json, manifest_signature, submitted_by)
             VALUES (${PLUGIN_ID}::uuid, ${PLUGIN_SLUG}, '1.0.0', 1, '{}'::jsonb, 'test', ${SYSTEM.actorId}::uuid)
             ON CONFLICT DO NOTHING`;
    const [tpl] = (await tx`
      SELECT t.id::text AS id FROM templates t
       WHERE t.deleted_at IS NULL
         AND (SELECT count(*) FROM page_types pt
               WHERE pt.deleted_at IS NULL AND pt.chat_branch_id IS NULL
                 AND pt.definition->'templates' ? t.id::text) = 1
       ORDER BY t.slug LIMIT 1`) as { id: string }[];
    const [page] = (await tx`
      INSERT INTO pages (slug, title, template_id, current_path, page_type_confirmed)
      VALUES (${`${P}-page`}, 'P', ${tpl?.id}::uuid, ${`/${P}-page`}, true)
      RETURNING id::text AS id`) as { id: string }[];
    pageId = page?.id ?? "";
    await tx`INSERT INTO redirects (from_path, to_path, status_code, created_by)
             VALUES (${`/${P}-old/hello`}, ${`/${P}-page`}, 301, ${SYSTEM.actorId}::uuid)
             ON CONFLICT DO NOTHING`;
    const [target] = (await tx`
      INSERT INTO deploy_targets (env, name, out_dir) VALUES ('staging', ${`${P}-target`}, '/tmp/tdi')
      RETURNING id::text AS id`) as { id: string }[];
    targetId = target?.id ?? "";
    const [other] = (await tx`
      INSERT INTO deploy_targets (env, name, out_dir) VALUES ('staging', ${`${P}-target-b`}, '/tmp/tdi-b')
      RETURNING id::text AS id`) as { id: string }[];
    otherTargetId = other?.id ?? "";
  });
  await wipe();
});

afterAll(async () => {
  await wipe();
  await admin(async (tx) => {
    for (const id of [targetId, otherTargetId]) {
      await tx`DELETE FROM projection_releases WHERE run_id IN (SELECT id FROM deploy_runs WHERE target_id = ${id}::uuid)`;
      await tx`DELETE FROM deploy_runs WHERE target_id = ${id}::uuid`;
      await tx`DELETE FROM deploy_targets WHERE id = ${id}::uuid`;
    }
    await tx`DELETE FROM redirects WHERE from_path LIKE ${`/${P}-%`}`;
    await tx`DELETE FROM pages WHERE id = ${pageId}::uuid`;
    await tx`DELETE FROM plugins WHERE id = ${PLUGIN_ID}::uuid`;
  });
  await drainProjectionOnce(adapter, staging);
  await adapter.close();
  await staging.close();
});

const CSV = [
  "sourceKey,parentKey,page,authorName,content,submittedAt",
  `wp:1,,/${P}-page,Anna,"Hello,\nworld",2019-05-04T10:00:00Z`,
  `wp:2,wp:1,https://old.example.com/${P}-old/hello/,Ben,Reply,2019-05-04 12:00:00+02:00`,
  "wp:3,,/nowhere,Carl,Lost,2019-05-04T10:00:00Z",
].join("\n");

describe("importing comments from a file", () => {
  let importId = "";

  it("refuses to write while rows have problems, and says which", async () => {
    const uploadId = await upload("comments.csv", CSV);
    const report = await importOk({
      kind: "comments",
      uploadIds: [uploadId],
      sourceLabel: "WordPress test",
    });
    expect(report.written).toBe(false);
    expect(report.counts).toMatchObject({ rows: 3, imported: 2, invalid: 1 });
    expect(report.problems.map((p) => [p.reason, p.count])).toEqual([["page-not-found", 1]]);
    expect(await archived()).toEqual([]);
  });

  it("imports the good rows with skipInvalid: pages by path and by an old URL's redirect, parents kept", async () => {
    const uploadId = await upload("comments.csv", CSV);
    const report = await importOk({
      kind: "comments",
      uploadIds: [uploadId],
      sourceLabel: "WordPress test",
      skipInvalid: true,
    });
    expect(report.counts).toMatchObject({ imported: 2, invalid: 1 });
    importId = report.importId ?? "";
    expect(report.state).toBe("draft");
    // What the plugin got: both rows on the page, the reply naming its
    // parent's row, the dates as instants whatever their spelling.
    const rows = [...written.entries()]
      .filter(([, c]) => c.importId === importId)
      .sort(([, a], [, b]) => a.authorName.localeCompare(b.authorName));
    expect(rows.map(([, c]) => [c.authorName, c.pageId])).toEqual([
      ["Anna", pageId],
      ["Ben", pageId],
    ]);
    const [[annaRow, anna], [, ben]] = rows as [string, WrittenComment][];
    expect(anna.content).toBe("Hello,\nworld");
    expect(ben.parentId).toBe(annaRow);
    expect(new Date(anna.submittedAt).toISOString()).toBe("2019-05-04T10:00:00.000Z");
    expect(new Date(ben.submittedAt).toISOString()).toBe("2019-05-04T10:00:00.000Z");
    expect(await archived()).toEqual(["Anna", "Ben"]);
  });

  it("skips what an import already holds, whether it is the same import or another", async () => {
    const again = await importOk({
      kind: "comments",
      uploadIds: [await upload("comments.csv", CSV)],
      importId,
      skipInvalid: true,
    });
    expect(again.counts).toMatchObject({ imported: 0, unchanged: 2 });
    const other = await importOk({
      kind: "comments",
      rows: [
        {
          sourceKey: "wp:1",
          page: `/${P}-page`,
          authorName: "Anna",
          content: "Changed",
          submittedAt: "2019-05-04T10:00:00Z",
        },
      ],
      sourceLabel: "second try",
    });
    expect(other.counts).toMatchObject({ imported: 0, unchanged: 1 });
    expect(await archived()).toEqual(["Anna", "Ben"]);
  });

  it("refuses columns the kind does not take, before reading a row", async () => {
    const r = await runDataImport(deps(), CALLER, {
      kind: "comments",
      rows: [
        {
          sourceKey: "wp:9",
          page: `/${P}-page`,
          authorName: "E",
          content: "x",
          submittedAt: "2019-05-04T10:00:00Z",
          email: "e@example.com",
        },
      ],
      sourceLabel: "x",
    });
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.message).toContain("drop email");
  });

  it("lets the plugin refuse a row it cannot show (HTML) and reports a parent loop", async () => {
    const report = await importOk({
      kind: "comments",
      rows: [
        {
          sourceKey: "h:1",
          page: `/${P}-page`,
          authorName: "H",
          content: "<p>tag</p>",
          submittedAt: "2019-05-04T10:00:00Z",
        },
        {
          sourceKey: "c:1",
          parentKey: "c:2",
          page: `/${P}-page`,
          authorName: "C1",
          content: "a",
          submittedAt: "2019-05-04T10:00:00Z",
        },
        {
          sourceKey: "c:2",
          parentKey: "c:1",
          page: `/${P}-page`,
          authorName: "C2",
          content: "b",
          submittedAt: "2019-05-04T10:00:00Z",
        },
      ],
      sourceLabel: "edge cases",
      skipInvalid: true,
    });
    expect(report.problems.map((p) => p.reason).sort()).toEqual(["parent-not-found", "refused"]);
    expect(report.counts.imported).toBe(0);
    await undoDataImport(deps(), CALLER, report.importId ?? "");
  });

  it("writes nothing on a dry run", async () => {
    const report = await importOk({
      kind: "comments",
      rows: [
        {
          sourceKey: "d:1",
          page: `/${P}-page`,
          authorName: "Dry",
          content: "x",
          submittedAt: "2019-05-04T10:00:00Z",
        },
      ],
      sourceLabel: "dry",
      dryRun: true,
    });
    expect(report).toMatchObject({ dryRun: true, written: false, importId: null });
    expect(report.counts.imported).toBe(1);
    expect(await archived()).toEqual(["Anna", "Ben"]);
  });

  it("undone after it shipped: rows stay until the undo ships, and the keys are free again", async () => {
    const r1 = await run("2026-11-01T10:00:00Z");
    await stamp(r1);
    await point("live", r1);
    expect(await archived("live")).toEqual(["Anna", "Ben"]);
    const undo = await undoDataImport(deps(), CALLER, importId);
    expect(undo.ok).toBe(true);
    expect(undo.ok && undo.undo.state).toBe("undo-pending");
    expect(await archived()).toEqual([]);
    const r2 = await run("2026-11-02T10:00:00Z");
    await stamp(r2);
    expect(await archived({ build: r2 })).toEqual([]);
    // Review of #1972 — Publish live refuses a Stage that shows an undo no
    // Stage it keeps pages from built: here the undo's Stage failed after a
    // later Stage began (its pages may still show the rows).
    const r3 = await run("2026-11-03T10:00:00Z");
    expect(await unbuilt(r2)).toEqual([]);
    expect(await unbuilt(r3)).toEqual([]);
    await setStatus(r2, "failed");
    expect(await unbuilt(r3)).toEqual([{ id: importId, undo: true, heldBy: "failed-stage" }]);
    // r2 started after r1: r1 shows the import and built it.
    expect(await unbuilt(r1)).toEqual([]);
    await setStatus(r2, "succeeded");
    // A build that started before the undo was stamped still carries them.
    expect(await archived({ build: r1 })).toEqual(["Anna", "Ben"]);
    expect(await archived("live")).toEqual(["Anna", "Ben"]);
    await point("live", r2);
    expect(await archived("live")).toEqual([]);
    const again = await importOk({
      kind: "comments",
      rows: [
        {
          sourceKey: "wp:1",
          page: `/${P}-page`,
          authorName: "Anna",
          content: "Again",
          submittedAt: "2019-05-04T10:00:00Z",
        },
      ],
      sourceLabel: "re-import",
    });
    expect(again.counts.imported).toBe(1);
  });

  it("undone before any build carried it: its rows are removed at once", async () => {
    const list = await execute(registry, adapter, HUMAN, "data_imports.list", { kind: "comments" });
    const fresh = (
      list.ok
        ? (list.value as { imports: { importId: string; sourceLabel: string }[] }).imports
        : []
    ).find((i) => i.sourceLabel === "re-import");
    expect(writtenOf(fresh?.importId)).toHaveLength(1);
    const undo = await undoDataImport(deps(), CALLER, fresh?.importId ?? "");
    expect(undo.ok && undo.undo.state).toBe("undone");
    expect(writtenOf(fresh?.importId)).toEqual([]);
  });
});

describe("a chat's import", () => {
  it("waits for the Stage that ships its chat", async () => {
    const chat = await admin(async (tx) => {
      const [s] = (await tx`
        INSERT INTO chat_sessions (created_by, title, chat_branch_id)
        VALUES (${HUMAN.actorId}::uuid, 'tdi chat', gen_random_uuid())
        RETURNING id::text AS id`) as { id: string }[];
      return s?.id ?? "";
    });
    const r = await runDataImport(
      deps(),
      { ...CALLER, chatSessionId: chat },
      {
        kind: "comments",
        rows: [
          {
            sourceKey: "chat:1",
            page: `/${P}-page`,
            authorName: "Chatty",
            content: "x",
            submittedAt: "2019-05-04T10:00:00Z",
          },
        ],
        sourceLabel: "chat import",
      },
    );
    if (!r.ok) throw new Error(r.message);
    const r3 = await run("2026-11-03T10:00:00Z");
    await stamp(r3);
    expect(await archived({ build: r3 })).not.toContain("Chatty");
    await adapter.withAdminTransaction(SYSTEM, (tx) => mergeChatImports(tx, [chat]));
    const r4 = await run("2026-11-04T10:00:00Z");
    await stamp(r4);
    expect(await archived({ build: r4 })).toContain("Chatty");
    // Codex review: a later Stage's stamp never reaches an earlier build.
    expect(await archived({ build: r3 })).not.toContain("Chatty");
    await undoDataImport(deps(), CALLER, r.report.importId ?? "");
  });
});

describe("review findings", () => {
  it("review of #1992 — a Stage that holds the stamp counts as built for another only when it ended first, whichever started first", async () => {
    const report = await importOk({
      kind: "comments",
      rows: [
        {
          sourceKey: "ro:1",
          page: `/${P}-page`,
          authorName: "Rae",
          content: "Reverse order",
          submittedAt: "2019-05-04T10:00:00Z",
        },
      ],
      sourceLabel: "reverse order",
    });
    const id = report.importId ?? "";
    const mine = async (runId: string) => (await unbuilt(runId)).filter((r) => r.id === id);
    // S1 starts and stamps the import. S2 starts later but takes the
    // staging-publication lease first, plans without the import and ends;
    // S1 ends after it. Before, Publish live of S2 (the latest Stage to
    // start) went through because S1 started first, and shipped the page
    // without the comment.
    const s1 = await run("2027-01-01T10:00:00Z");
    await stamp(s1);
    const s2 = await run("2027-01-01T10:01:00Z");
    await setFinished(s2, "2027-01-01T10:05:00Z");
    await setFinished(s1, "2027-01-01T10:09:00Z");
    expect(await mine(s2)).toEqual([{ id, undo: false, heldBy: "later-stage" }]);
    // S1 ended first: S2 planned on its record.
    await setFinished(s1, "2027-01-01T10:04:00Z");
    expect(await mine(s2)).toEqual([]);
    // A Stage that took the stamp over after S3 started and ended before S3
    // planned built the pages S3 keeps: before, S3 was refused.
    const s3 = await run("2027-01-01T11:00:00Z");
    const taker = await run("2027-01-01T11:01:00Z");
    await admin(
      (tx) => tx`UPDATE data_imports SET staged_run_id = ${taker}::uuid WHERE id = ${id}::uuid`,
    );
    await setFinished(taker, "2027-01-01T11:03:00Z");
    await setFinished(s3, "2027-01-01T11:08:00Z");
    expect(await mine(s3)).toEqual([]);
    await undoDataImport(deps(), CALLER, id);
  });

  it("review of #1972 — a Stage of another staging target leaves the stamp to the Stage that built the import, and Publish live of that target's next Stage is not refused", async () => {
    const report = await importOk({
      kind: "comments",
      rows: [
        {
          sourceKey: "st:1",
          page: `/${P}-page`,
          authorName: "Sam",
          content: "Two staging targets",
          submittedAt: "2019-05-04T10:00:00Z",
        },
      ],
      sourceLabel: "two staging targets",
    });
    const a1 = await run("2026-11-20T10:00:00Z");
    await stamp(a1);
    const holder = async (): Promise<string | null> => {
      const [row] = await admin(
        (tx) => tx`SELECT staged_run_id::text AS run FROM data_imports
                   WHERE id = ${report.importId ?? ""}::uuid`,
      );
      return (row as { run: string | null } | undefined)?.run ?? null;
    };
    // Before, the other target's Stage took the stamp over, and Publish
    // live of this target's next Stage refused the import its own Stage had
    // built; its Stage took the stamp back in turn.
    const b1 = await run("2026-11-21T10:00:00Z", otherTargetId);
    await stamp(b1);
    expect(await holder()).toBe(a1);
    const a2 = await run("2026-11-22T10:00:00Z");
    await stamp(a2);
    expect(await holder()).toBe(a1);
    expect(await unbuilt(a2)).toEqual([]);
    expect(await unbuilt(b1)).toEqual([]);
    await undoDataImport(deps(), CALLER, report.importId ?? "");
  });

  it("a reply in a new import keeps the parent an earlier import holds", async () => {
    const first = await importOk({
      kind: "comments",
      rows: [
        {
          sourceKey: "p:1",
          page: `/${P}-page`,
          authorName: "Parent",
          content: "p",
          submittedAt: "2019-05-04T10:00:00Z",
        },
      ],
      sourceLabel: "first",
    });
    const second = await importOk({
      kind: "comments",
      rows: [
        {
          sourceKey: "p:1",
          page: `/${P}-page`,
          authorName: "Parent",
          content: "p",
          submittedAt: "2019-05-04T10:00:00Z",
        },
        {
          sourceKey: "p:2",
          parentKey: "p:1",
          page: `/${P}-page`,
          authorName: "Child",
          content: "c",
          submittedAt: "2019-05-04T11:00:00Z",
        },
      ],
      sourceLabel: "second",
    });
    expect(second.counts).toMatchObject({ imported: 1, unchanged: 1 });
    const parentRow = [...written.entries()].find(([, c]) => c.importId === first.importId)?.[0];
    const [child] = writtenOf(second.importId);
    expect(parentRow).toBeDefined();
    expect(child?.parentId).toBe(parentRow ?? "");
    await undoDataImport(deps(), CALLER, second.importId ?? "");
    await undoDataImport(deps(), CALLER, first.importId ?? "");
  });

  it("a reply whose parent the plugin refused is not written either", async () => {
    const report = await importOk({
      kind: "comments",
      rows: [
        {
          sourceKey: "r:1",
          page: `/${P}-page`,
          authorName: "R1",
          content: "<b>tag</b>",
          submittedAt: "2019-05-04T10:00:00Z",
        },
        {
          sourceKey: "r:2",
          parentKey: "r:1",
          page: `/${P}-page`,
          authorName: "R2",
          content: "reply",
          submittedAt: "2019-05-04T11:00:00Z",
        },
      ],
      sourceLabel: "refused parent",
      skipInvalid: true,
    });
    expect(report.counts.imported).toBe(0);
    expect(report.problems.map((p) => [p.reason, p.count])).toEqual([
      ["parent-not-found", 1],
      ["refused", 1],
    ]);
    await undoDataImport(deps(), CALLER, report.importId ?? "");
  });

  it("an undo whose removal failed can be repeated", async () => {
    let fail = true;
    const flaky: ImportKind = {
      ...commentsKind(),
      remove: async (w, importId, refs) => {
        if (fail) throw new Error("storage away");
        await commentsKind().remove(w, importId, refs);
      },
    };
    const d: DataImportDeps = { ...deps(), kinds: () => [flaky, redirectsImportKind] };
    const report = await importOk({
      kind: "comments",
      rows: [
        {
          sourceKey: "u:1",
          page: `/${P}-page`,
          authorName: "U",
          content: "u",
          submittedAt: "2019-05-04T10:00:00Z",
        },
      ],
      sourceLabel: "flaky undo",
    });
    const first = await undoDataImport(d, CALLER, report.importId ?? "");
    expect(first.ok).toBe(false);
    const got = await execute(registry, adapter, HUMAN, "data_imports.get", {
      importId: report.importId,
    });
    expect(got.ok && (got.value as { state: string }).state).toBe("removal-pending");
    fail = false;
    const again = await undoDataImport(d, CALLER, report.importId ?? "");
    expect(again.ok && again.undo.state).toBe("undone");
    expect(writtenOf(report.importId)).toEqual([]);
  });

  it("a chat whose only change is an import is an open change", async () => {
    const chat = await admin(async (tx) => {
      const [s] = (await tx`
        INSERT INTO chat_sessions (created_by, title, chat_branch_id, branch_kind)
        VALUES (${HUMAN.actorId}::uuid, 'tdi open', gen_random_uuid(), 'draft')
        RETURNING id::text AS id`) as { id: string }[];
      return s?.id ?? "";
    });
    const r = await runDataImport(
      deps(),
      { ...CALLER, chatSessionId: chat },
      {
        kind: "comments",
        rows: [
          {
            sourceKey: "o:1",
            page: `/${P}-page`,
            authorName: "O",
            content: "o",
            submittedAt: "2019-05-04T10:00:00Z",
          },
        ],
        sourceLabel: "open change",
      },
    );
    if (!r.ok) throw new Error(r.message);
    const open = await execute(registry, adapter, HUMAN, "chat.list_open_changes", {
      mineOnly: true,
    });
    if (!open.ok) throw new Error(JSON.stringify(open.error));
    const mine = (
      open.value as {
        chats: { chatSessionId: string; pendingCount: number; pendingImports: number }[];
      }
    ).chats.find((c) => c.chatSessionId === chat);
    expect(mine).toMatchObject({ pendingImports: 1, pendingCount: 1 });
    await undoDataImport(deps(), CALLER, r.report.importId ?? "");
  });

  it("pages the list by exact time and id", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await execute(registry, adapter, HUMAN, "data_imports.open", {
        owner: "core",
        kind: "redirects",
        release: "target",
        sourceLabel: `page ${i}`,
      });
      if (!r.ok) throw new Error(JSON.stringify(r.error));
      ids.push((r.value as { importId: string }).importId);
    }
    // One instant for all three: only the id tells them apart.
    await admin(
      (tx) =>
        tx`UPDATE data_imports SET created_at = '2026-11-20T10:00:00.123456Z' WHERE id = ANY(${ids}::uuid[])`,
    );
    const seen: string[] = [];
    let cursor: unknown;
    for (let i = 0; i < 100; i++) {
      const r = await execute(registry, adapter, HUMAN, "data_imports.list", {
        kind: "redirects",
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      if (!r.ok) throw new Error(JSON.stringify(r.error));
      const v = r.value as { imports: { importId: string }[]; nextCursor: unknown };
      seen.push(...v.imports.map((x) => x.importId).filter((x) => ids.includes(x)));
      if (!v.nextCursor) break;
      cursor = v.nextCursor;
    }
    expect(new Set(seen)).toEqual(new Set(ids));
    expect(seen).toHaveLength(3);
  });
});

describe("importing redirects", () => {
  it("saves them as pending changes, refuses an address it did not write, and undoes only its own", async () => {
    const report = await importOk({
      kind: "redirects",
      rows: [
        { sourceKey: `/${P}-a`, fromPath: `/${P}-a`, toPath: `/${P}-page`, statusCode: "301" },
      ],
      sourceLabel: "Yoast",
    });
    expect(report.counts.imported).toBe(1);
    expect(report.state).toBe("written");
    const pending = await admin(
      (tx) => tx`SELECT state FROM pending_redirects WHERE address = ${`/${P}-a`}`,
    );
    expect(pending).toEqual([{ state: "staged" }]);
    const second = await importOk({
      kind: "redirects",
      rows: [{ sourceKey: `/${P}-a`, fromPath: `/${P}-a`, toPath: `/${P}-page` }],
      sourceLabel: "again",
    });
    expect(second.counts).toMatchObject({ imported: 0, unchanged: 1 });
    const undo = await undoDataImport(deps(), CALLER, report.importId ?? "");
    expect(undo.ok).toBe(true);
    const after = await admin(
      (tx) => tx`SELECT to_path FROM pending_redirects WHERE address = ${`/${P}-a`}`,
    );
    expect(after.length === 0 || (after[0] as { to_path: string | null }).to_path === null).toBe(
      true,
    );
  });
});

describe("what plugins read (ctx.imports)", () => {
  it("serves the plugin its own rows as the database it writes shows them", async () => {
    const read = (view: string) =>
      execute(
        registry,
        adapter,
        { ...SYSTEM, actorKind: "plugin", pluginId: PLUGIN_ID },
        "data_imports.plugin_rows",
        {
          kind: "comments",
          view,
        },
      );
    const report = await importOk({
      kind: "comments",
      rows: [
        {
          sourceKey: "pr:1",
          page: `/${P}-page`,
          authorName: "Rows",
          content: "x",
          submittedAt: "2019-05-04T10:00:00Z",
        },
      ],
      sourceLabel: "plugin rows",
    });
    const count = async (view: string) => {
      const r = await read(view);
      if (!r.ok) throw new Error(JSON.stringify(r.error));
      return (r.value as { rows: { sourceKey: string }[] }).rows.filter(
        (x) => x.sourceKey === "pr:1",
      ).length;
    };
    expect(await count("draft")).toBe(1);
    expect(await count("live")).toBe(0);
    const r5 = await run("2026-11-05T10:00:00Z");
    await stamp(r5);
    await point("live", r5);
    expect(await count("live")).toBe(1);
    expect(await count("staging")).toBe(0);
    await undoDataImport(deps(), CALLER, report.importId ?? "");
  });
});
