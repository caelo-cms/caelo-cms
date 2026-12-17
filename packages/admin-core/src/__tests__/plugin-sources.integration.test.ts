// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — external data sources from the admin's side:
 *
 * - people and the AI read where a source stands, fetch it now, try it
 *   without writing, pause it and discard a held result;
 * - applying a held result is a person's decision: the AI's direct call is
 *   refused, its proposal carries the server's counts, and the approver's
 *   click applies the document;
 * - plugin health names a failing, a held and a paused source;
 * - an installed plugin reads its document in the Deno sandbox, in parts,
 *   with the document as its only handle;
 * - a submission whose source fetches too often, or lacks the grant, is
 *   refused before an Owner is asked.
 *
 * The fetcher is a fake the tests control: no test reaches the network.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
  activateApprovedExternalPlugin,
  bootstrap,
  hostInfra,
  loadedPlugins,
  resetPluginHost,
  runPluginSource,
  type SourceFetchRequest,
  type SourceFetchResult,
} from "@caelo-cms/plugin-host";
import { definePlugin, type PluginContextTier1 } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import type { ToolContext } from "../ai/tools/dispatch.js";
import {
  fetchPluginSourceTool,
  listPluginSourcesTool,
  setPluginSourceTool,
} from "../ai/tools/plugin-source-tools.js";
import type { PluginSourceView } from "../external-sources/ops.js";
import { confirmHeldSource, describeSourceRun, runSourceNow } from "../external-sources/run-now.js";
import { externalSourceProblems, type PluginHealth } from "../ops/plugins/health.js";
import { registerAdminOps } from "../register.js";

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "t1990",
};
const owner = { ...SYSTEM, actorId: crypto.randomUUID(), actorKind: "human" as const };
const ai = { ...SYSTEM, actorId: crypto.randomUUID(), actorKind: "ai" as const };
const SHIPPED = "t1990-feed";
const URL_UPDATES = "https://example.org/t1990/updates.json";
const URL_BIG = "https://example.org/t1990/big.json";

let adapter: DatabaseAdapter;
const registry = new OperationRegistry();
const installed: { slug: string; pluginId: string }[] = [];
let sandboxed = "";

/** How often the shipped plugin's reader ran, and what it got asking for a page's settings. */
let readerCalls = 0;
let entitySettings = "";

const served = new Map<string, string | Error>();
/** Runs once inside the next fetch, before it answers: something changes in between. */
let duringFetch: (() => Promise<void>) | null = null;

async function fetcher(request: SourceFetchRequest): Promise<SourceFetchResult> {
  const between = duringFetch;
  duringFetch = null;
  if (between) await between();
  const body = served.get(request.url);
  if (body === undefined) throw new Error(`${request.url} answered HTTP 404`);
  if (body instanceof Error) throw body;
  return {
    kind: "document",
    bytes: new TextEncoder().encode(body),
    contentType: "application/json",
    etag: null,
  };
}

interface Entry {
  entry_id: string;
  title: string;
}
const entries = (n: number): Entry[] =>
  Array.from({ length: n }, (_, i) => ({ entry_id: `e${i + 1}`, title: `Update ${i + 1}` }));
const serve = (url: string, rows: Entry[]) => served.set(url, JSON.stringify({ entries: rows }));

async function op<T>(name: string, input: unknown, actor: ExecutionContext = SYSTEM): Promise<T> {
  const r = await execute(registry, adapter, actor, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function refusal(name: string, input: unknown, actor: ExecutionContext): Promise<string> {
  const r = await execute(registry, adapter, actor, name, input);
  if (r.ok) throw new Error(`${name} should have been refused`);
  return JSON.stringify(r.error);
}

async function until(test: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await test())) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(50);
  }
}

async function source(pluginSlug: string, name: string): Promise<PluginSourceView> {
  const { sources } = await op<{ sources: PluginSourceView[] }>("plugin_sources.list", {
    pluginSlug,
  });
  const found = sources.find((s) => s.name === name);
  if (!found) throw new Error(`no source ${pluginSlug}/${name}`);
  return found;
}

/** The titles the shipped plugin's table holds, by key. */
async function stored(slug: string): Promise<Record<string, string>> {
  const schema = `plugin_${slug.replace(/-/g, "_")}`;
  const plugin = loadedPlugins.bySlug(slug);
  if (!plugin) throw new Error(`${slug} is not loaded`);
  const rows = await adapter.withAdminTransaction(
    { ...SYSTEM, pluginId: plugin.pluginId },
    async (tx) =>
      (await tx.execute(
        sql`SELECT entry_id, title FROM ${sql.raw(`"${schema}"."updates"`)} WHERE caelo_deleted_at IS NULL`,
      )) as unknown as Entry[],
  );
  return Object.fromEntries(rows.map((r) => [r.entry_id, r.title]));
}

const toolCtx = () => ({ registry, adapter }) as unknown as ToolContext;

const SOURCE = {
  name: "updates",
  description: "Updates of the outside feed.",
  url: URL_UPDATES,
  schedule: "17 * * * *",
  maxBytes: 2_000_000,
  operation: "read_updates",
  fills: "updates",
  key: "entry_id",
  mode: "mirror",
  maxRows: 5000,
} as const;
const UPDATES_TABLE = {
  description: "One row per update.",
  columns: { entry_id: "string", title: "text" },
  direction: { adminOnly: { draft: false } },
  indexes: [["entry_id"]],
} as const;

const shipped = definePlugin<PluginContextTier1>({
  slug: SHIPPED,
  version: "1.0.0",
  tier: 1,
  manifestFormat: 2,
  tables: { updates: UPDATES_TABLE },
  requestedCapabilities: ["external_data"],
  externalSources: [SOURCE],
  config: {
    prefix: {
      type: "string",
      label: "Prefix",
      description: "Put before every title.",
      effect: "none",
      default: "",
      maxLength: 40,
    },
  },
  operations: {
    read_updates: async (ctx) => {
      readerCalls += 1;
      const prefix = String((await ctx.config?.get())?.prefix ?? "");
      // A page's or module's settings are not a source call's to read.
      entitySettings = await (ctx.config?.configured("page") ?? Promise.resolve([])).then(
        () => "readable",
        (e: Error) => e.message,
      );
      const doc = JSON.parse(await (ctx.source as { text(): Promise<string> }).text()) as {
        entries: Entry[];
      };
      return { rows: doc.entries.map((e) => ({ ...e, title: `${prefix}${e.title}` })) };
    },
  },
});

/** An installed (Tier 2) plugin whose reader also reports what the sandbox gave it. */
function installedSource(slug: string): string {
  return `export default {slug:"${slug}",version:"1.0.0",tier:2,operations:{
    read_updates: async (ctx) => {
      const text = await ctx.source.text();
      const doc = JSON.parse(text);
      const probe = [
        "origin=" + ctx.invocation.origin,
        "adminQuery=" + typeof ctx.adminQuery,
        "cms=" + typeof ctx.cms,
        "ai=" + typeof ctx.ai,
        "email=" + typeof ctx.email,
        "type=" + ctx.source.contentType,
        "bytes=" + (ctx.source.bytes === new TextEncoder().encode(text).length),
      ].join(" ");
      return { rows: [...doc.entries, { entry_id: "probe", title: probe }] };
    }
  }};`;
}

function installedManifest(slug: string, over: Record<string, unknown> = {}) {
  return {
    slug,
    version: "1.0.0",
    tier: 2,
    manifestFormat: 2,
    tables: { updates: UPDATES_TABLE },
    operations: ["read_updates"],
    requestedCapabilities: ["external_data"],
    capabilityReasons: { external_data: "Show the updates of our public feed" },
    externalSources: [{ ...SOURCE, url: URL_BIG }],
    ...over,
  };
}

beforeAll(async () => {
  if (!process.env.ADMIN_DATABASE_URL || !process.env.PUBLIC_ADMIN_DATABASE_URL)
    throw new Error("Dedicated test DB URLs required");
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: process.env.ADMIN_DATABASE_URL,
    publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL,
  });
  registerAdminOps(registry);
  await adapter.withAdminTransaction(SYSTEM, async (tx) => {
    await tx.execute(
      sql`INSERT INTO actors(id,kind,display_name) VALUES (${owner.actorId}::uuid,'human','Source test'), (${ai.actorId}::uuid,'ai','Source test AI')`,
    );
    await tx.execute(
      sql`INSERT INTO users(id,email,password_hash) VALUES (${owner.actorId}::uuid,${`${owner.actorId}@example.test`},'test-only')`,
    );
    await tx.execute(
      sql`INSERT INTO user_roles(user_id,role_id) SELECT ${owner.actorId}::uuid,id FROM roles WHERE name='owner'`,
    );
  });
  const report = await bootstrap({
    infra: { adapter, registry, fetchSourceDocument: fetcher },
    pluginsRoot: "/unused",
    systemActorId: SYSTEM.actorId,
    testPlugins: [{ definition: shipped }],
  });
  expect(report.failed).toEqual([]);

  sandboxed = `t1990-sbx-${crypto.randomUUID().slice(0, 6)}`;
  const staged = await op<{ installationId: string; pluginId: string; artifactDigest: string }>(
    "plugins.stage_installation",
    { manifest: installedManifest(sandboxed), source: installedSource(sandboxed) },
  );
  installed.push({ slug: sandboxed, pluginId: staged.pluginId });
  const list = await op<{ installations: { id: string; currentStateDigest: string }[] }>(
    "plugins.list_installations",
    {},
  );
  await op(
    "plugins.approve_installation",
    {
      installationId: staged.installationId,
      artifactDigest: staged.artifactDigest,
      expectedStateDigest: list.installations.find((i) => i.id === staged.installationId)
        ?.currentStateDigest,
      capabilities: ["external_data"],
    },
    owner,
  );
  expect(await activateApprovedExternalPlugin(staged.installationId)).toEqual({ loaded: true });
});

afterAll(async () => {
  resetPluginHost();
  await adapter.withAdminTransaction(SYSTEM, async (tx) => {
    for (const i of installed)
      await tx.execute(sql`DELETE FROM plugins WHERE id = ${i.pluginId}::uuid`);
    await tx.execute(sql`DELETE FROM plugins WHERE slug = ${SHIPPED}`);
    await tx.execute(sql`DELETE FROM user_roles WHERE user_id = ${owner.actorId}::uuid`);
    await tx.execute(sql`DELETE FROM users WHERE id = ${owner.actorId}::uuid`);
  });
  await adapter.close();
});

/** The shipped plugin's table and source state, emptied. */
beforeEach(async () => {
  served.clear();
  const plugin = loadedPlugins.bySlug(SHIPPED);
  if (!plugin) throw new Error("not loaded");
  await adapter.withAdminTransaction({ ...SYSTEM, pluginId: plugin.pluginId }, async (tx) => {
    await tx.execute(sql`DELETE FROM "plugin_t1990_feed"."updates"`);
    await tx.execute(
      sql`DELETE FROM plugin_source_state WHERE plugin_id = ${plugin.pluginId}::uuid`,
    );
    await tx.execute(
      sql`DELETE FROM plugin_pending_actions WHERE plugin_id = ${plugin.pluginId}::uuid`,
    );
  });
});

describe("external sources for people and the AI (#1990)", () => {
  it("lists a source that never ran with its declaration and when it runs", async () => {
    const s = await source(SHIPPED, "updates");
    expect(s).toMatchObject({
      pluginSlug: SHIPPED,
      url: URL_UPDATES,
      fills: "updates",
      mode: "mirror",
      paused: false,
      lastRunAt: null,
      held: null,
      goesLive: "minutes",
    });
    expect(s.nextRunAt).not.toBeNull();
    const listed = await listPluginSourcesTool.handler(ai, {}, toolCtx());
    expect(listed.content).toContain(`${SHIPPED} / updates`);
    expect(listed.content).toContain("never ran");
  });

  it("fetches now on request, tries without writing, and says what happened", async () => {
    serve(URL_UPDATES, entries(3));
    const trial = await fetchPluginSourceTool.handler(
      ai,
      { pluginSlug: SHIPPED, source: "updates", dryRun: true },
      toolCtx(),
    );
    expect(trial.ok).toBe(true);
    expect(trial.content).toContain("a run would add 3");
    expect(await stored(SHIPPED)).toEqual({});
    expect((await source(SHIPPED, "updates")).lastRunAt).toBeNull();

    const run = await fetchPluginSourceTool.handler(
      ai,
      { pluginSlug: SHIPPED, source: "updates" },
      toolCtx(),
    );
    expect(run.content).toContain("3 new, 0 changed and 0 removed");
    expect(Object.keys(await stored(SHIPPED))).toHaveLength(3);
    expect(await source(SHIPPED, "updates")).toMatchObject({
      lastOutcome: "applied",
      rowCount: 3,
      lastChange: { inserted: 3, updated: 0, removed: 0 },
    });
  });

  it("names the plugin's sources when asked for one it does not have", async () => {
    const r = await runSourceNow({ registry, adapter }, ai, {
      pluginSlug: SHIPPED,
      source: "nope",
      dryRun: false,
    });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toContain("it declares updates");
  });

  it("pauses and resumes a source, and health says so", async () => {
    const paused = await setPluginSourceTool.handler(
      ai,
      { pluginSlug: SHIPPED, source: "updates", paused: true },
      toolCtx(),
    );
    expect(paused.content).toContain("paused");
    expect(await source(SHIPPED, "updates")).toMatchObject({ paused: true, nextRunAt: null });
    const { plugins } = await op<{ plugins: { slug: string; health: PluginHealth }[] }>(
      "plugins.list",
      {},
    );
    const health = plugins.find((p) => p.slug === SHIPPED)?.health as PluginHealth;
    expect(externalSourceProblems(health.externalSources)).toEqual([
      "source updates: paused; it fetches nothing until someone resumes it",
    ]);
    await setPluginSourceTool.handler(
      ai,
      { pluginSlug: SHIPPED, source: "updates", paused: false },
      toolCtx(),
    );
    expect((await source(SHIPPED, "updates")).paused).toBe(false);
  });

  it("shows a failing source in health, with the other website's text marked for the AI", async () => {
    served.set(URL_UPDATES, new Error(`${URL_UPDATES} answered HTTP 503`));
    const run = await fetchPluginSourceTool.handler(
      ai,
      { pluginSlug: SHIPPED, source: "updates" },
      toolCtx(),
    );
    expect(run.ok).toBe(false);
    expect(run.content).toContain("<site-data>");
    const s = await source(SHIPPED, "updates");
    expect(s).toMatchObject({ lastOutcome: "failed", failures: 1 });
    expect(s.lastError).toContain("HTTP 503");
    const { plugins } = await op<{ plugins: { slug: string; health: PluginHealth }[] }>(
      "plugins.list",
      {},
    );
    const health = plugins.find((p) => p.slug === SHIPPED)?.health as PluginHealth;
    expect(externalSourceProblems(health.externalSources)[0]).toContain("failing since");
  });
});

describe("the plugin's settings are part of what reads a document (#1990)", () => {
  it("reads an unchanged document again after the settings changed, and only then", async () => {
    serve(URL_UPDATES, entries(2));
    const plugin = loadedPlugins.bySlug(SHIPPED);
    if (!plugin) throw new Error("not loaded");
    const source = (plugin.definition.externalSources ?? [])[0];
    if (!source) throw new Error("no source");
    const scheduled = () => runPluginSource(hostInfra(), plugin, source, { trigger: "schedule" });
    expect(await scheduled()).toMatchObject({ outcome: "applied" });
    expect(await stored(SHIPPED)).toEqual({ e1: "Update 1", e2: "Update 2" });
    // A source call reads the plugin's own settings, and no page's or module's.
    expect(entitySettings).toContain("reads the plugin's own settings only");
    const calls = readerCalls;
    expect(await scheduled()).toEqual({ outcome: "unchanged" });
    expect(readerCalls).toBe(calls);
    await op("plugin_config.update", { pluginSlug: SHIPPED, patch: { prefix: "New: " } });
    expect(await scheduled()).toMatchObject({ outcome: "applied", counts: { updated: 2 } });
    expect(readerCalls).toBe(calls + 1);
    expect(await stored(SHIPPED)).toEqual({ e1: "New: Update 1", e2: "New: Update 2" });
    await op("plugin_config.update", { pluginSlug: SHIPPED, patch: { prefix: "" } });
  });

  it("reads the document with the settings the run started with, also when they change while it fetches", async () => {
    serve(URL_UPDATES, entries(2));
    const plugin = loadedPlugins.bySlug(SHIPPED);
    const source = plugin?.definition.externalSources?.[0];
    if (!plugin || !source) throw new Error("not loaded");
    const scheduled = () => runPluginSource(hostInfra(), plugin, source, { trigger: "schedule" });
    duringFetch = () =>
      op("plugin_config.update", { pluginSlug: SHIPPED, patch: { prefix: "Late: " } });
    // The rows are the old settings' rows, and so is the reader they are recorded under.
    expect(await scheduled()).toMatchObject({ outcome: "applied" });
    expect(await stored(SHIPPED)).toEqual({ e1: "Update 1", e2: "Update 2" });
    // The next run sees the new settings and reads the unchanged document again.
    expect(await scheduled()).toMatchObject({ outcome: "applied", counts: { updated: 2 } });
    expect(await stored(SHIPPED)).toEqual({ e1: "Late: Update 1", e2: "Late: Update 2" });
    await op("plugin_config.update", { pluginSlug: SHIPPED, patch: { prefix: "" } });
  });
});

describe("a held result is a person's decision (#1990)", () => {
  async function hold(): Promise<string> {
    serve(URL_UPDATES, entries(30));
    await runSourceNow({ registry, adapter }, owner, {
      pluginSlug: SHIPPED,
      source: "updates",
      dryRun: false,
    });
    serve(URL_UPDATES, entries(5));
    const held = await fetchPluginSourceTool.handler(
      ai,
      { pluginSlug: SHIPPED, source: "updates" },
      toolCtx(),
    );
    expect(held.content).toContain("is held and nothing was written");
    expect(held.content).toContain("First removed keys: <site-data>");
    const digest = (await source(SHIPPED, "updates")).held?.digest;
    if (!digest) throw new Error("nothing held");
    expect(held.content).toContain(digest);
    return digest;
  }

  /** The reader whose counts the held result shows. */
  async function heldReader(): Promise<string> {
    const reader = (await source(SHIPPED, "updates")).held?.reader;
    if (!reader) throw new Error("nothing held");
    return reader;
  }

  it("the AI cannot confirm it, and a person's confirmation applies the document", async () => {
    const digest = await hold();
    const reader = await heldReader();
    const target = { pluginSlug: SHIPPED, source: "updates", digest, reader };
    expect(await refusal("plugin_sources.confirm_held", target, ai)).toContain("ActorScope");
    expect(Object.keys(await stored(SHIPPED))).toHaveLength(30);
    const r = await confirmHeldSource({ registry, adapter }, owner, target);
    expect(r.ok && r.value).toMatchObject({ outcome: "applied", counts: { removed: 25 } });
    expect(Object.keys(await stored(SHIPPED))).toHaveLength(5);
    expect((await source(SHIPPED, "updates")).held).toBeNull();
  });

  it("the AI's proposal carries the server's counts, and the approver's click applies it", async () => {
    const digest = await hold();
    const proposed = await op<{ proposalId: string; preview: Record<string, unknown> }>(
      "plugins.propose_apply_source_result",
      { pluginSlug: SHIPPED, source: "updates", digest },
      ai,
    );
    expect(proposed.preview).toMatchObject({
      stored: 30,
      result: 5,
      removed: 25,
      table: "updates",
    });
    expect(String(proposed.preview.effect)).toContain("25 of 30 entries are removed");
    // The AI cannot apply its own proposal.
    expect(
      await refusal("plugins.execute_proposal", { proposalId: proposed.proposalId }, ai),
    ).toContain("ActorScope");
    await op("plugins.execute_proposal", { proposalId: proposed.proposalId }, owner);
    await until(async () => Object.keys(await stored(SHIPPED)).length === 5);
    expect((await source(SHIPPED, "updates")).held).toBeNull();
  });

  it("refuses a proposal for a result that is not held, and an approval after the document changed", async () => {
    const digest = await hold();
    expect(
      await refusal(
        "plugins.propose_apply_source_result",
        { pluginSlug: SHIPPED, source: "updates", digest: "0".repeat(64) },
        ai,
      ),
    ).toContain("no result with this digest waits for a decision");
    const proposed = await op<{ proposalId: string }>(
      "plugins.propose_apply_source_result",
      { pluginSlug: SHIPPED, source: "updates", digest },
      ai,
    );
    // Another document is held in the meantime: the approval names the old one.
    serve(URL_UPDATES, entries(4));
    await runSourceNow({ registry, adapter }, owner, {
      pluginSlug: SHIPPED,
      source: "updates",
      dryRun: false,
    });
    expect(
      await refusal("plugins.execute_proposal", { proposalId: proposed.proposalId }, owner),
    ).toContain("stale proposal");
    expect(Object.keys(await stored(SHIPPED))).toHaveLength(30);
  });

  it("is confirmed for the reader whose counts were seen: the same document held anew under another is another result", async () => {
    const digest = await hold();
    const seen = await heldReader();
    const proposed = await op<{ proposalId: string }>(
      "plugins.propose_apply_source_result",
      { pluginSlug: SHIPPED, source: "updates", digest },
      ai,
    );
    // The settings change, and the next run holds the same document again,
    // read by the new settings: other counts could stand behind it now.
    await op("plugin_config.update", { pluginSlug: SHIPPED, patch: { prefix: "New: " } });
    await runSourceNow({ registry, adapter }, owner, {
      pluginSlug: SHIPPED,
      source: "updates",
      dryRun: false,
    });
    const now = await source(SHIPPED, "updates");
    expect(now.held).toMatchObject({ digest, state: "pending" });
    expect(now.held?.reader).not.toBe(seen);
    // Neither the old card nor a click on a page loaded before confirms it.
    expect(
      await refusal("plugins.execute_proposal", { proposalId: proposed.proposalId }, owner),
    ).toContain("stale proposal");
    expect(
      await refusal(
        "plugin_sources.confirm_held",
        { pluginSlug: SHIPPED, source: "updates", digest, reader: seen },
        owner,
      ),
    ).toContain("no result with this digest waits for a decision");
    expect((await source(SHIPPED, "updates")).held?.state).toBe("pending");
    expect(Object.keys(await stored(SHIPPED))).toHaveLength(30);
    await op("plugin_config.update", { pluginSlug: SHIPPED, patch: { prefix: "" } });
  });

  it("takes no confirmation once discarded: fetching it again holds it anew", async () => {
    const digest = await hold();
    await op(
      "plugin_sources.discard_held",
      { pluginSlug: SHIPPED, source: "updates", digest },
      owner,
    );
    const proposal = { pluginSlug: SHIPPED, source: "updates", digest };
    const target = { ...proposal, reader: await heldReader() };
    expect(await refusal("plugin_sources.confirm_held", target, owner)).toContain(
      "no result with this digest waits for a decision",
    );
    expect(await refusal("plugins.propose_apply_source_result", proposal, ai)).toContain(
      "no result with this digest waits for a decision",
    );
    expect(Object.keys(await stored(SHIPPED))).toHaveLength(30);
    // A person who wants it after all fetches again: held anew, to be decided.
    const again = await runSourceNow({ registry, adapter }, owner, {
      pluginSlug: SHIPPED,
      source: "updates",
      dryRun: false,
    });
    expect(again.ok && again.value).toMatchObject({ outcome: "held" });
    expect((await source(SHIPPED, "updates")).held?.state).toBe("pending");
    const r = await confirmHeldSource({ registry, adapter }, owner, target);
    expect(r.ok && r.value).toMatchObject({ outcome: "applied" });
    expect(Object.keys(await stored(SHIPPED))).toHaveLength(5);
  });

  it("is skipped once the AI discarded it for the operator", async () => {
    const digest = await hold();
    const r = await setPluginSourceTool.handler(
      ai,
      { pluginSlug: SHIPPED, source: "updates", discardHeld: digest },
      toolCtx(),
    );
    expect(r.content).toContain("discarded");
    expect((await source(SHIPPED, "updates")).held?.state).toBe("discarded");
    expect(Object.keys(await stored(SHIPPED))).toHaveLength(30);
  });
});

describe("an installed plugin reads its document in the sandbox (#1990)", () => {
  it("gets the whole document in parts, and nothing but the document", async () => {
    // Larger than one sandbox message, with characters of two and four bytes.
    const big = Array.from({ length: 4000 }, (_, i) => ({
      entry_id: `e${i + 1}`,
      title: `Änderung ${i + 1} – Übersicht für Größe und Maß 🚀 ${"x".repeat(80)}`,
    }));
    const body = JSON.stringify({ entries: big });
    expect(body.length).toBeGreaterThan(3 * 128 * 1024);
    served.set(URL_BIG, body);
    const r = await runSourceNow({ registry, adapter }, owner, {
      pluginSlug: sandboxed,
      source: "updates",
      dryRun: false,
    });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect(describeSourceRun("updates", r.value)).toContain("4001 new");
    const rows = await stored(sandboxed);
    expect(rows.e4000).toBe(big[3999]?.title);
    expect(rows.probe).toBe(
      "origin=source adminQuery=undefined cms=undefined ai=undefined email=undefined type=application/json bytes=true",
    );
  }, 120_000);
});

describe("a submission with an external source (#1990)", () => {
  const stage = (over: Record<string, unknown>) => {
    const slug = `t1990-bad-${crypto.randomUUID().slice(0, 6)}`;
    return refusal(
      "plugins.stage_installation",
      { manifest: installedManifest(slug, over), source: installedSource(slug) },
      SYSTEM,
    );
  };

  it("is refused when it fetches more often than every 15 minutes", async () => {
    expect(await stage({ externalSources: [{ ...SOURCE, schedule: "*/5 * * * *" }] })).toContain(
      "fetches every 5 minute(s) at its closest",
    );
  });

  it("is refused when its reader reaches for the network itself", async () => {
    const slug = `t1990-net-${crypto.randomUUID().slice(0, 6)}`;
    const source = installedSource(slug).replace(
      "const text = await ctx.source.text();",
      'await fetch("https://example.org/"); const text = await ctx.source.text();',
    );
    expect(
      await refusal(
        "plugins.stage_installation",
        { manifest: installedManifest(slug), source },
        SYSTEM,
      ),
    ).toContain("fetch() is not allowed");
  });

  it("is refused without the grant, and for an address that is not public https", async () => {
    expect(await stage({ requestedCapabilities: [], capabilityReasons: {} })).toContain(
      "external_data",
    );
    expect(
      await stage({ externalSources: [{ ...SOURCE, url: "http://10.0.0.5/updates.json" }] }),
    ).toContain("must start with https://");
  });
});

describe("list sources read from data, and the definition check at submission", () => {
  /** A declared list source: the build reads it from the table, no operation answers it. */
  const DECLARED_LIST = {
    name: "latest_updates",
    label: "Updates",
    description: "The newest updates, read from the plugin's table.",
    from: { table: "updates", key: "site", order: [{ column: "entry_id", dir: "desc" }], max: 50 },
    fields: { title: { column: "title", type: "text", label: "Title" } },
  };

  it("a plugin whose list sources are all read from data is approved and activated", async () => {
    // The live-test plugin of #1990 on 0.12.36: approved, then activation
    // failed with SandboxRenderPointMismatch on its listSources.
    const slug = `t1990-list-${crypto.randomUUID().slice(0, 6)}`;
    const staged = await op<{ installationId: string; pluginId: string; artifactDigest: string }>(
      "plugins.stage_installation",
      {
        manifest: installedManifest(slug, {
          requestedCapabilities: ["external_data", "list_sources"],
          capabilityReasons: {
            external_data: "Show the updates of our public feed",
            list_sources: "Offer the updates to modules as a list",
          },
          listSources: [DECLARED_LIST],
        }),
        source: installedSource(slug),
      },
    );
    installed.push({ slug, pluginId: staged.pluginId });
    const list = await op<{ installations: { id: string; currentStateDigest: string }[] }>(
      "plugins.list_installations",
      {},
    );
    await op(
      "plugins.approve_installation",
      {
        installationId: staged.installationId,
        artifactDigest: staged.artifactDigest,
        expectedStateDigest: list.installations.find((i) => i.id === staged.installationId)
          ?.currentStateDigest,
        capabilities: ["external_data", "list_sources"],
      },
      owner,
    );
    expect(await activateApprovedExternalPlugin(staged.installationId)).toEqual({ loaded: true });
  }, 120_000);

  it("a submission whose code does not answer a point its manifest announces is refused before staging", async () => {
    const slug = `t1990-node-${crypto.randomUUID().slice(0, 6)}`;
    // A list source with `node` is answered by code: the definition must
    // name a listSourcesOperation, and this one does not.
    const message = await refusal(
      "plugins.stage_installation",
      {
        manifest: installedManifest(slug, {
          requestedCapabilities: ["external_data", "list_sources"],
          capabilityReasons: {
            external_data: "Show the updates of our public feed",
            list_sources: "Offer the updates to modules as a list",
          },
          listSources: [
            {
              name: "picked",
              label: "Picked updates",
              description: "Updates picked by code.",
              node: { label: "Update", fields: [{ name: "title", label: "Title", type: "text" }] },
            },
          ],
        }),
        source: installedSource(slug),
      },
      SYSTEM,
    );
    expect(message).toContain("does not declare what its manifest says");
    expect(message).toContain("SandboxRenderPointMismatch");
    expect(message).toContain("nothing was staged");
    const rows = await adapter.withAdminTransaction(SYSTEM, (tx) =>
      tx.execute(sql`SELECT count(*)::int AS n FROM plugins WHERE slug = ${slug}`),
    );
    expect((rows as unknown as { n: number }[])[0]?.n).toBe(0);
  }, 120_000);
});
