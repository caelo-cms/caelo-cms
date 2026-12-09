// Final-bundle measurement (not committed): on a seeded scale-gate fixture
// (two languages, every shipped plugin, a header menu on every news page),
// Stage in process and measure, per step: wall ms, the plan, and the admin
// role's statements and buffers (pg_stat_statements), with the planner's
// reader read and the link check's reader read broken out.
// Copy into <worktree>/scripts/scale-gate/ and run from the worktree root:
//   bun scripts/scale-gate/final-measure.ts --out out.json
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bootstrap, resetCollectionStores } from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { LocalVolumeAdapter, setMediaStorage } from "../../packages/admin-core/src/media/storage.ts";
import { setDeployBridge } from "../../packages/admin-core/src/ops/deploy.ts";
import { registerAdminOps } from "../../packages/admin-core/src/register.ts";
import { TEST_MEDIA_DIGEST } from "../../packages/admin-core/src/__tests__/fixtures/media-digest.ts";
import { SHIPPED_PLUGINS } from "./plugins.ts";

const out = process.argv[process.argv.indexOf("--out") + 1] as string;
const adminUrl = process.env.ADMIN_DATABASE_URL as string;
const superUrl = `postgres://caelo:caelo_ci@localhost:${process.env.PGPORT}/cms_admin`;
const adapter = new DatabaseAdapter({
  adminDatabaseUrl: adminUrl,
  publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL as string,
});
const registry = new OperationRegistry();
registerAdminOps(registry);
setDeployBridge({ registry, adapter });
const root = mkdtempSync(join(tmpdir(), "final-measure-"));
setMediaStorage(new LocalVolumeAdapter(join(root, "media")));
process.env.CAELO_SKIP_STAGING_SERVE_CHECK = "1";
process.env.MEDIA_ROOT_DIR = join(root, "media");
process.env.CAELO_COLLECTIONS_STAGING_STORE = `file://${join(root, "cs")}`;
process.env.CAELO_COLLECTIONS_LIVE_STORE = `file://${join(root, "cl")}`;
resetCollectionStores();
const SYS: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "final-measure",
};
const raw = new SQL(adminUrl, { max: 2 });
const su = new SQL(superUrl, { max: 1 });
await su.unsafe("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
const sys = <T>(fn: (tx: SQL) => Promise<T>) =>
  raw.begin(async (tx) => {
    await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
    return fn(tx as unknown as SQL);
  }) as Promise<T>;
const report = await bootstrap({
  infra: { adapter, registry },
  pluginsRoot: "/dev/null/unused",
  systemActorId: SYS.actorId,
  testPlugins: SHIPPED_PLUGINS.map((definition) => ({ definition })),
});
if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
const [owner] = (await sys(
  (tx) => tx`SELECT id::text AS id FROM users WHERE email = 'owner@scale-gate.example'`,
)) as { id: string }[];
const HUMAN: ExecutionContext = { actorId: owner?.id as string, actorKind: "human", requestId: "m" };
const op = async <T>(name: string, input: unknown, ctx = SYS): Promise<T> => {
  const r = await execute(registry, adapter, ctx, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error).slice(0, 600)}`);
  return r.value as T;
};
const results: Record<string, unknown>[] = [];
const PATTERNS: Record<string, string> = {
  readers: "%stage_page_dep%",
  refReaders: "%stage_reference_%",
};
const dbCost = async () => {
  const rows = (await su.unsafe(`
    SELECT sum(s.calls)::bigint AS statements,
           sum(s.shared_blks_hit + s.shared_blks_read)::bigint AS buffers,
           ${Object.entries(PATTERNS)
             .map(
               ([k, p]) =>
                 `sum(CASE WHEN s.query LIKE '${p}' THEN s.shared_blks_hit + s.shared_blks_read ELSE 0 END)::bigint AS ${k}`,
             )
             .join(", ")}
    FROM pg_stat_statements s JOIN pg_roles r ON r.oid = s.userid
    WHERE r.rolname = 'admin_role'`)) as Record<string, string>[];
  const top = (await su.unsafe(`
    SELECT left(regexp_replace(s.query, '\\s+', ' ', 'g'), 160) AS q, s.calls::int AS calls,
           (s.shared_blks_hit + s.shared_blks_read)::bigint AS buffers, s.rows::bigint AS rows
    FROM pg_stat_statements s JOIN pg_roles r ON r.oid = s.userid
    WHERE r.rolname = 'admin_role'
      AND (s.query LIKE '%stage_page_dep%' OR s.query LIKE '%stage_reference_%'
           OR s.query LIKE '%page_variants%')
    ORDER BY 3 DESC LIMIT 12`)) as Record<string, unknown>[];
  return {
    ...Object.fromEntries(Object.entries(rows[0] ?? {}).map(([k, v]) => [k, Number(v ?? 0)])),
    top: top.map((t) => ({ ...t, buffers: Number(t.buffers), rows: Number(t.rows) })),
  };
};
const step = async (label: string, fn: () => Promise<Record<string, unknown>>) => {
  await su.unsafe("SELECT pg_stat_statements_reset()");
  const t0 = performance.now();
  const extra = await fn();
  const ms = Math.round(performance.now() - t0);
  const row = { label, ms, ...extra, db: await dbCost() };
  console.log(JSON.stringify(row));
  results.push(row);
};
const stage = (label: string) =>
  step(label, async () => {
    const r = await op<{ runId: string; buildPlan: unknown }>(
      "deploy.trigger",
      { targetName: "staging", repoRoot: root },
      HUMAN,
    );
    const [run] = (await sys(
      (tx) => tx`SELECT page_count FROM deploy_runs WHERE id = ${r.runId}::uuid`,
    )) as { page_count: number }[];
    return { pages: run?.page_count, plan: r.buildPlan };
  });
// The fixture leaves the site language unset (the agents' runs never Stage).
await sys((tx) => tx`UPDATE site_defaults SET site_language = 'en' WHERE id = 1`);
await stage("first Stage");
const keyStats = await sys(
  (tx) => tx`SELECT count(*)::int AS pages, sum(cardinality(deps))::int AS keys,
                    (SELECT count(*)::int FROM stage_reference_pages) AS ref_pages,
                    (SELECT sum(cardinality(keys))::int FROM stage_reference_pages) AS ref_keys
             FROM stage_page_deps`,
);
console.log(JSON.stringify({ keyStats }));
results.push({ label: "key stats", keyStats });
await stage("second Stage, nothing changed");

const [en] = (await sys(
  (tx) => tx`SELECT p.id::text AS id FROM pages p
             WHERE p.slug LIKE 'news-%' AND p.status = 'published'
             ORDER BY p.slug LIMIT 1 OFFSET 57`,
)) as { id: string }[];
await op(
  "page_module_content.set_many",
  {
    items: [
      {
        pageId: en?.id,
        blockName: "content",
        position: 0,
        contentValues: { heading: "One page changed", body: "<p>Only this page.</p>" },
      },
    ],
  },
  HUMAN,
);
await stage("one-page Stage");
// An upload no page shows.
const sha256 = createHash("sha256").update("final-measure-upload").digest("hex");
const storageKey = `fm/${sha256}.webp`;
const file = join(root, "media", storageKey);
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, "bytes");
await op(
  "media.upload",
  {
    sha256,
    originalName: "unreferenced.png",
    mime: "image/png",
    sizeBytes: 5,
    width: 1280,
    height: 720,
    alt: "unreferenced",
    storageKey,
    variants: [
      {
        variant: "webp-1200",
        format: "webp",
        width: 1200,
        height: 675,
        sizeBytes: 5,
        storageKey,
        digest: TEST_MEDIA_DIGEST,
      },
    ],
  },
  HUMAN,
);
await stage("media upload Stage (unreferenced)");

// The draft link check after a one-page edit on a chat of the shared draft.
const session = await op<{ chatSessionId: string; chatBranchId: string }>(
  "chat.create_session",
  { title: "measure" },
  HUMAN,
);
const chat: ExecutionContext = {
  ...HUMAN,
  chatSessionId: session.chatSessionId,
  chatBranchId: session.chatBranchId,
} as ExecutionContext;
const [other] = (await sys(
  (tx) => tx`SELECT p.id::text AS id FROM pages p
             WHERE p.slug LIKE 'news-%' AND p.status = 'published'
             ORDER BY p.slug LIMIT 1 OFFSET 71`,
)) as { id: string }[];
await op(
  "page_module_content.set_many",
  {
    items: [
      {
        pageId: other?.id,
        blockName: "content",
        position: 0,
        contentValues: { heading: "Checked on the draft", body: "<p>One page.</p>" },
      },
    ],
  },
  chat,
);
await step("draft link check", async () => {
  const v = await op<{ blocking: number; warnings: number }>(
    "links.check_references",
    { for: "publish", includeWarnings: true, limit: 100 },
    chat,
  );
  return { blocking: v.blocking, warnings: v.warnings };
});

// searchVIU's shape, last: with a layout header international-site's chrome
// variants read the shared content, so every content edit builds every page
// until D (#1880).
// searchVIU's shape: every news page's layout header shows the shared menu.
const [tpl] = (await sys(
  (tx) => tx`SELECT id::text AS id FROM templates WHERE slug = 'sg-news'`,
)) as { id: string }[];
const menuPages = (await sys(
  (tx) => tx`SELECT id::text AS id FROM pages WHERE slug LIKE 'news-%' AND status = 'published'
             ORDER BY slug LIMIT 5`,
)) as { id: string }[];
const menu = (labels: string[]) => ({
  slug: "m-menu",
  name: "Main menu",
  purpose: "The header's navigation",
  type: "links",
  items: menuPages.map((p, i) => ({
    node: "link",
    values: { label: labels[i] ?? `Entry ${i}`, link: { href: `caelo:page/${p.id}` } },
  })),
});
const lists = await op<{ lists: { id: string }[] }>("lists.upsert_many", { lists: [menu([])] });
const { layoutId } = await op<{ layoutId: string }>("layouts.create", {
  slug: "m-layout",
  displayName: "Layout with a header",
  html: '<body><caelo-slot name="header"></caelo-slot><caelo-slot name="content"></caelo-slot></body>',
  css: "",
  blocks: [
    { name: "header", displayName: "Header", position: 0 },
    { name: "content", displayName: "Content", position: 1 },
  ],
});
const header = await op<{ moduleId: string }>("modules.create", {
  slug: "m-header",
  displayName: "Header",
  description: "The site header: the main menu.",
  kind: "chrome",
  html: '<nav class="menu">{{#menu}}<a href="{{link}}">{{label}}</a>{{/menu}}</nav>',
  fields: [
    {
      name: "menu",
      kind: "list",
      label: "Menu",
      listType: "links",
      bind: "shared",
      list: `caelo:list/${lists.lists[0]?.id}`,
    },
  ],
});
await op("layout_modules.set", { layoutId, blockName: "header", moduleIds: [header.moduleId] });
await op("templates.set_layout", { templateId: tpl?.id, layoutId });
await stage("Stage with the header added");
await op("lists.upsert_many", { lists: [menu(["Changed entry"])] }, HUMAN);
await stage("menu-change Stage");

// A first Stage of never-published pages: the news pages lose their first
// publication (as if they had never gone live), the Stage builds them, and
// the Stage after it changes nothing.
await sys((tx) => tx`UPDATE pages SET first_published_at = NULL WHERE slug LIKE 'news-%'`);
await stage("Stage of never-published pages");
await stage("Stage after it, nothing changed");
await Bun.write(out, JSON.stringify(results, null, 2));
await raw.end();
await su.end();
rmSync(root, { recursive: true, force: true });
process.exit(0);
