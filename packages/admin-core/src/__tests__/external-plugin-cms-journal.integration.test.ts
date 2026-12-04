// SPDX-License-Identifier: MPL-2.0

/**
 * #1729 Phase B1 — the `cms_admin` and `change_journal` brokers for a
 * runtime-installed plugin, end to end on a real Postgres and the real
 * Deno sandbox: staged, approved by an Owner, activated
 * (docs/dev/external-plugin-brokers.md §5.2, §7.1).
 *
 *   - `ctx.cms.call` runs only the operations the receipt names; a chat's
 *     core write lands on the chat's branch, a render's is refused, and an
 *     operation behind a plugin handle is refused for every plugin;
 *   - #1843: a draft-feed subscription to the plugin's own table gets an
 *     item for a main write on main and for a chat write on that chat's
 *     branch (its answer lands on the branch), with its run inputs;
 *   - a draft subscription without the cms_admin receipt is refused, and so
 *     is a manifest that still declares the removed `changeConsumer`;
 *   - #1845: a plugin whose release, approved before the update, still
 *     declares `changeConsumer`, `pageOutputObserver` and
 *     `auditFindingsOperation` keeps running
 *     after it, without them: the error is recorded and shown, Publish live
 *     refuses with the next step, and its version on the content feed,
 *     approved by the Owner, clears it.
 *
 * Integration tier against a throwaway Postgres (never the dev DB).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activateApprovedExternalPlugin,
  bootstrap,
  drainChangeConsumers,
  externalArtifactDigest,
  loadedPlugins,
  pluginsRunningWithout,
  resetPluginHost,
  resetPluginHostSync,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import type { PluginInvocation } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import { activePluginProblems, describePluginProblems } from "../deploy/plugin-problems.js";
import { lockPluginRow } from "../locks.js";
import { registerAdminOps } from "../register.js";
import { adoptTemplateIntoHomePageType } from "./_template-page-type.js";

let adapter: DatabaseAdapter;
let pluginsRoot: string;
const registry = new OperationRegistry();
const system = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system" as const,
  requestId: "external-b1-test",
};
const PFX = "b1-";
/** Templates survive the per-file reset: a run's fixtures get their own slugs. */
const RUN = crypto.randomUUID().slice(0, 8);
/** Every plugin this file installs: their schemas outlive the per-file reset. */
const SCHEMAS = [
  "b1-cms",
  "b1-journal",
  "b1-no-read",
  "b1-old-consumer",
  "b1-grows",
  "b1-keyed",
  "b1-legacy",
  "b1-removed",
].map((slug) => `plugin_${slug.replaceAll("-", "_")}`);
const dropSchemas = () =>
  adapter.withAdminTransaction(system, async (tx) => {
    for (const schema of SCHEMAS)
      await tx.execute(sql.raw(`DROP SCHEMA IF EXISTS ${schema} CASCADE`));
  });

type Ctx = { actorId: string; actorKind: "system" | "human" | "ai"; requestId: string };

async function call(name: string, input: unknown, ctx: Ctx = system) {
  const result = await execute(registry, adapter, ctx, name, input);
  if (!result.ok) throw new Error(`${name}: ${JSON.stringify(result.error)}`);
  return result.value;
}

let ownerCtx: Ctx;
async function owner(): Promise<Ctx> {
  const id = crypto.randomUUID();
  await adapter.withAdminTransaction(system, async (tx) => {
    await tx.execute(
      sql`INSERT INTO actors (id,kind,display_name) VALUES (${id}::uuid,'human','owner')`,
    );
    await tx.execute(
      sql`INSERT INTO users (id,email,password_hash) VALUES (${id}::uuid,${`${id}@example.test`},'test-only')`,
    );
    await tx.execute(
      sql`INSERT INTO user_roles (user_id,role_id) SELECT ${id}::uuid,id FROM roles WHERE name='owner'`,
    );
  });
  return { ...system, actorId: id, actorKind: "human" as const };
}

/** Stage, approve as an Owner and activate one external artifact. */
async function installExternal(
  m: Record<string, unknown> & { requestedCapabilities: string[] },
  src: string,
): Promise<{ pluginId: string }> {
  const staged = (await call("plugins.stage_installation", { manifest: m, source: src })) as {
    installationId: string;
    pluginId: string;
    artifactDigest: string;
  };
  const review = (await call("plugins.list_installations", {})) as {
    installations: { id: string; currentStateDigest: string }[];
  };
  const item = review.installations.find((row) => row.id === staged.installationId);
  if (!item) throw new Error("review missing");
  await call(
    "plugins.approve_installation",
    {
      installationId: staged.installationId,
      artifactDigest: staged.artifactDigest,
      expectedStateDigest: item.currentStateDigest,
      capabilities: m.requestedCapabilities,
    },
    ownerCtx,
  );
  const loaded = await activateApprovedExternalPlugin(staged.installationId);
  if (!loaded.loaded) throw new Error(`activation failed: ${loaded.reason}`);
  return { pluginId: staged.pluginId };
}

/** A chat on the site's shared draft, acting for the Owner. */
async function chat(name: string): Promise<PluginInvocation> {
  const r = (await call("chat.create_session", { title: `${PFX}${name}` })) as {
    chatSessionId: string;
    chatBranchId: string;
  };
  return {
    origin: "chat",
    actorId: ownerCtx.actorId,
    operatorActorId: ownerCtx.actorId,
    chatBranchId: r.chatBranchId,
    chatTaskId: r.chatSessionId,
  };
}

async function run<T>(
  slug: string,
  operationName: string,
  args: unknown,
  invocation: PluginInvocation,
) {
  const r = await runPluginOperation({ pluginSlug: slug, operationName, args, invocation });
  if (!r.ok) throw new Error(`${slug}.${operationName}: ${r.error.message}`);
  return r.value as T;
}

async function refusal(
  slug: string,
  operationName: string,
  args: unknown,
  invocation: PluginInvocation,
) {
  const r = await runPluginOperation({ pluginSlug: slug, operationName, args, invocation });
  if (r.ok) throw new Error(`${slug}.${operationName} was expected to be refused`);
  return r.error.message;
}

let pageId = "";

beforeAll(async () => {
  if (!process.env.ADMIN_DATABASE_URL || !process.env.PUBLIC_ADMIN_DATABASE_URL)
    throw new Error("DB URLs required");
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: process.env.ADMIN_DATABASE_URL,
    publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL,
  });
  registerAdminOps(registry);
  await dropSchemas();
  pluginsRoot = await mkdtemp(join(tmpdir(), "caelo-b1-test-"));
  await bootstrap({
    infra: { adapter, registry, lockPluginRow },
    pluginsRoot,
    systemActorId: system.actorId,
  });
  ownerCtx = await owner();
  const db = new SQL(process.env.ADMIN_DATABASE_URL);
  try {
    await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const tpl = (await tx`
        INSERT INTO templates (slug, display_name, html, layout_id)
        VALUES (${`${PFX}tpl-${RUN}`}, 'T', '<body><caelo-slot name="content">_</caelo-slot></body>',
                (SELECT id FROM layouts WHERE slug = 'site-default'))
        RETURNING id::text AS id`) as { id: string }[];
      const templateId = tpl[0]?.id ?? "";
      await adoptTemplateIntoHomePageType(tx, templateId);
      await tx`INSERT INTO template_blocks (template_id, name, display_name, position)
        VALUES (${templateId}::uuid, 'content', 'Content', 0)`;
      const p = (await tx`
        INSERT INTO pages (slug, short_title, title, template_id, status, page_type_confirmed)
        VALUES (${`${PFX}about-${RUN}`}, 'About', 'About us', ${templateId}::uuid, 'published', true)
        RETURNING id::text AS id`) as { id: string }[];
      pageId = p[0]?.id ?? "";
    });
  } finally {
    await db.end();
  }
  await call("pages.refresh_current_path", { pageId });
});

afterAll(async () => {
  resetPluginHost();
  await dropSchemas();
  await rm(pluginsRoot, { recursive: true, force: true });
  await adapter.close();
});

describe("cms_admin through the broker (#1729 §7.1)", () => {
  const SLUG = "b1-cms";
  beforeAll(async () => {
    await installExternal(
      {
        slug: SLUG,
        version: "1.0.0",
        tier: 2,
        manifestFormat: 2,
        tables: {},
        operations: ["call"],
        requestedCapabilities: ["cms_admin"],
        capabilityReasons: { cms_admin: "Read and rename pages" },
        capabilityConstraints: {
          cms_admin: { operations: ["pages.list", "pages.update"] },
        },
      },
      `export default {slug:"${SLUG}",version:"1.0.0",tier:2,operations:{
        call: async (ctx, args) => ctx.cms.call(args.op, args.input),
      }};`,
    );
  });

  const title = async (invocation: PluginInvocation) => {
    const r = await run<{ pages: { id: string; title: string }[] }>(
      SLUG,
      "call",
      { op: "pages.list", input: { pageIds: [pageId] } },
      invocation,
    );
    return r.pages.find((p) => p.id === pageId)?.title;
  };

  it("a chat's core write lands on the chat's branch, not on main", async () => {
    const c = await chat("cms-write");
    await run(SLUG, "call", { op: "pages.update", input: { pageId, title: "About the team" } }, c);
    expect(await title(c)).toBe("About the team");
    expect(await title({ origin: "owner-panel", actorId: ownerCtx.actorId })).toBe("About us");
  });

  it("a render reads core data and is refused a write", async () => {
    const render: PluginInvocation = { origin: "render", actorId: ownerCtx.actorId };
    expect(await title(render)).toBe("About us");
    expect(
      await refusal(SLUG, "call", { op: "pages.update", input: { pageId, title: "x" } }, render),
    ).toContain("a render only reads");
  });

  it("refuses an operation the receipt does not name, and one behind a plugin handle", async () => {
    const worker: PluginInvocation = { origin: "worker", actorId: ownerCtx.actorId };
    // Staging refuses an allowlist naming a handle's operation
    // (plugin-installations.integration.test.ts); the broker refuses the
    // call anyway, as a handle's operation before it reads the receipt.
    expect(await refusal(SLUG, "call", { op: "redirects.create", input: {} }, worker)).toContain(
      "not among the operations the Owner approved",
    );
    expect(await refusal(SLUG, "call", { op: "plugin_storage.list", input: {} }, worker)).toContain(
      "call it through that handle",
    );
  });
});

describe("the draft feed through the broker (#1729 §5.2, #1843)", () => {
  const SLUG = "b1-journal";

  beforeAll(async () => {
    await installExternal(
      {
        slug: SLUG,
        version: "1.0.0",
        tier: 2,
        manifestFormat: 2,
        tables: {
          notes: {
            description: "notes.",
            columns: { body: "text" },
            direction: { adminOnly: { draft: true } },
          },
          seen: {
            description: "seen.",
            columns: { note_id: "text", branch: "text" },
            direction: { adminOnly: { draft: true } },
            indexes: [["note_id"]],
          },
        },
        operations: ["add", "feed", "seen"],
        requestedCapabilities: ["cms_admin", "change_journal", "page_output"],
        capabilityReasons: {
          cms_admin: "The draft feed reads through it",
          change_journal: "Follow its own notes",
          page_output: "Receive them through the content feed",
        },
        capabilityConstraints: { cms_admin: { operations: ["modules.list"] } },
        contentFeed: {
          operation: "feed",
          subscriptions: [
            { name: "notes", feed: "draft", items: "ownRows", tables: ["notes"], lines: "all" },
          ],
          // Codex on #1845: a subscriber to its own rows alone has no item
          // kind; its run inputs are read all the same.
          runInputs: { ownTables: ["seen"] },
        },
      },
      `export default {slug:"${SLUG}",version:"1.0.0",tier:2,operations:{
        add: async (ctx, args) => ctx.adminQuery.insert("notes", { body: args.body }),
        // A pure function of the call: what it saw is its answer, stored by Caelo
        // on the call's branch.
        feed: async (_ctx, args) => {
          if (args.feed !== "draft") return undefined;
          if (!Array.isArray(args.run.ownTables.seen)) throw new Error("its run input did not come");
          const ids = args.ownRowChanges.filter((c) => c.table === "notes" && c.row).map((c) => c.id);
          if (ids.length === 0) return undefined;
          const branch = args.branchId ?? "main";
          return { rows: { seen: { upsert: ids.map((id) => ({ key: { note_id: id }, values: { branch } })) } } };
        },
        seen: async (ctx) => ({ seen: await ctx.adminQuery.list("seen", { limit: 100 }) }),
      }};`,
    );
  });

  const main: PluginInvocation = { origin: "worker", actorId: system.actorId };
  const drain = async () => {
    const reports = await drainChangeConsumers({ adapter, registry }, SLUG);
    for (const r of reports) if (r.error) throw new Error(`${r.slug}: ${r.error}`);
    return reports;
  };

  it("runs its full pass first, then hands a main write over as an item; the answer lands on main", async () => {
    const [first] = await drain();
    expect(first).toMatchObject({ slug: SLUG, rebuilt: true });
    await run(SLUG, "add", { body: "on main" }, main);
    const [batch] = await drain();
    expect(batch?.changes).toBeGreaterThan(0);
    const seen = await run<{ seen: { branch: string }[] }>(SLUG, "seen", {}, main);
    expect(seen.seen.map((r) => r.branch)).toEqual(["main"]);
  });

  it("hands a chat's write over on that chat's branch, and the answer lands there", async () => {
    const c = await chat("journal-write");
    await run(SLUG, "add", { body: "from the chat" }, c);
    await drain();
    const inChat = await run<{ seen: { branch: string }[] }>(SLUG, "seen", {}, c);
    expect(inChat.seen.map((r) => r.branch).sort()).toEqual(
      [c.chatBranchId as string, "main"].sort(),
    );
    // On main only the main write was seen: the branch's answer went to the branch.
    const onMain = await run<{ seen: { branch: string }[] }>(SLUG, "seen", {}, main);
    expect(onMain.seen.map((r) => r.branch)).toEqual(["main"]);
  });

  it("refuses a draft subscription without the cms_admin read grant, at staging", async () => {
    await expect(
      installExternal(
        {
          slug: "b1-no-read",
          version: "1.0.0",
          tier: 2,
          manifestFormat: 2,
          tables: {
            notes: {
              description: "notes.",
              columns: { body: "text" },
              direction: { adminOnly: { draft: true } },
            },
          },
          operations: ["feed"],
          requestedCapabilities: ["change_journal", "page_output"],
          capabilityReasons: {
            change_journal: "Follow page changes",
            page_output: "Receive them through the content feed",
          },
          contentFeed: {
            operation: "feed",
            subscriptions: [{ name: "pages", feed: "draft", items: "pages", lines: "main" }],
          },
        },
        `export default {slug:"b1-no-read",version:"1.0.0",tier:2,operations:{ feed: async () => undefined }};`,
      ),
    ).rejects.toThrow("a draft-feed subscription needs the cms_admin read grant");
  });

  it("#1843/#1845: measures a plugin in the sandbox when it is submitted, and the Owner cannot approve one whose cost per page grows", async () => {
    const manifest = (slug: string) => ({
      slug,
      version: "1.0.0",
      tier: 2,
      manifestFormat: 2,
      tables: {
        page_index: {
          description: "page index.",
          columns: { page_id: "text", title: "text" },
          direction: { adminOnly: { draft: true } },
          indexes: [["page_id"]],
        },
      },
      operations: ["feed"],
      requestedCapabilities: ["page_output"],
      capabilityReasons: {
        page_output: "Read the staged pages",
      },
      contentFeed: {
        operation: "feed",
        subscriptions: [
          {
            name: "pages",
            feed: "stage",
            items: "pages",
            details: ["output"],
            ownRows: [{ table: "page_index", key: "page_id" }],
          },
        ],
      },
    });
    const source = (
      slug: string,
      read: string,
    ) => `export default {slug:"${slug}",version:"1.0.0",tier:2,operations:{
      feed: async (ctx, args) => {
        ${read}
        return { rows: { page_index: { upsert: args.pages.map((p) => ({ key: { page_id: p.pageId }, values: { title: "t" } })) } } };
      },
    }};`;
    type Staged = {
      installationId: string;
      artifactDigest: string;
      feedCost: string[];
      refusal: string | null;
      unfinished: string | null;
    };
    // Submitted: measured before any approval, the verdict bound to the artifact.
    const grows = (await call("plugins.stage_installation", {
      manifest: manifest("b1-grows"),
      source: source("b1-grows", 'await ctx.adminQuery.readAll("page_index");'),
    })) as Staged;
    expect(grows.refusal).toContain("the cost per page of feed (pages) grows with the site");
    expect(grows.feedCost[0]).toContain("cannot be activated");
    const review = (await call("plugins.list_installations", {})) as {
      installations: { id: string; currentStateDigest: string; feedCost: string[] | null }[];
    };
    const item = review.installations.find((row) => row.id === grows.installationId);
    expect(item?.feedCost?.[0]).toContain("grows with the site, so it cannot be activated");
    // The Owner's approval is refused with the verdict; nothing was activated.
    const approve = (staged: Staged, stateDigest: string) =>
      execute(registry, adapter, ownerCtx, "plugins.approve_installation", {
        installationId: staged.installationId,
        artifactDigest: staged.artifactDigest,
        expectedStateDigest: stateDigest,
        capabilities: ["page_output"],
      });
    const refused = await approve(grows, item?.currentStateDigest ?? "");
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).toContain("Refused by the measurement before activation");
    // The verdict is the host's: no caller may write it.
    const forged = await execute(registry, adapter, ownerCtx, "plugins.record_installation_cost", {
      installationId: grows.installationId,
      artifactDigest: grows.artifactDigest,
      cost: { handlers: [], refusal: null, unfinished: null },
    });
    expect(forged.ok).toBe(false);
    // A handler that reads by the keys of its call: measured, approvable,
    // and its activation runs no measurement again.
    const keyed = (await call("plugins.stage_installation", {
      manifest: manifest("b1-keyed"),
      source: source(
        "b1-keyed",
        'await ctx.adminQuery.readByKeys("page_index", "page_id", args.pages.map((p) => p.pageId));',
      ),
    })) as Staged;
    expect(keyed.refusal).toBeNull();
    expect(keyed.feedCost[0]).toContain("does not grow with the site");
    const again = (await call("plugins.list_installations", {})) as {
      installations: { id: string; currentStateDigest: string }[];
    };
    const keyedItem = again.installations.find((row) => row.id === keyed.installationId);
    const approved = await approve(keyed, keyedItem?.currentStateDigest ?? "");
    expect(approved.ok).toBe(true);
    const started = Date.now();
    const loaded = await activateApprovedExternalPlugin(keyed.installationId);
    expect(loaded.loaded).toBe(true);
    // Two sites of 50 and 5,000 pages in the sandbox take far longer than
    // an activation that measures nothing.
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 300_000);

  it("#1843: updates a plugin whose running release still declared changeConsumer", async () => {
    const manifest = (version: string) => ({
      slug: "b1-legacy",
      version,
      tier: 2,
      manifestFormat: 2,
      tables: {
        notes: {
          description: "notes.",
          columns: { body: "text" },
          direction: { adminOnly: { draft: true } },
        },
      },
      operations: ["noop"],
      requestedCapabilities: [],
      capabilityReasons: {},
    });
    const source = (version: string) =>
      `export default {slug:"b1-legacy",version:"${version}",tier:2,operations:{ noop: async () => ({}) }};`;
    await installExternal(manifest("1.0.0"), source("1.0.0"));
    // The running release came from a release before #1843: its stored
    // manifest names the consumer the SDK has since removed.
    await adapter.withAdminTransaction(system, (tx) =>
      tx.execute(sql`
        UPDATE plugins SET manifest_json = manifest_json || ${JSON.stringify({
          changeConsumer: {
            operationName: "noop",
            rebuildOperationName: "noop",
            kinds: [],
            ownTables: ["notes"],
            lines: "main",
          },
        })}::text::jsonb
         WHERE slug = 'b1-legacy'`),
    );
    // Its update keeps the tables and activates: only they are compared.
    expect((await installExternal(manifest("1.0.1"), source("1.0.1"))).pluginId).toBeString();
  }, 60_000);

  it("refuses a manifest that still declares changeConsumer, with the next step", async () => {
    await expect(
      installExternal(
        {
          slug: "b1-old-consumer",
          version: "1.0.0",
          tier: 2,
          manifestFormat: 2,
          tables: {},
          operations: ["onChanges", "rebuild"],
          requestedCapabilities: ["change_journal"],
          capabilityReasons: { change_journal: "React to page changes" },
          changeConsumer: {
            operationName: "onChanges",
            rebuildOperationName: "rebuild",
            kinds: [],
            lines: "main",
          },
        },
        `export default {slug:"b1-old-consumer",version:"1.0.0",tier:2,operations:{
          onChanges: async () => ({}), rebuild: async () => ({}),
        }};`,
      ),
    ).rejects.toThrow("changeConsumer was removed (#1843): subscribe in contentFeed");
  });
});

describe("#1845 — an update keeps running an installed plugin whose release declares removed fields", () => {
  const SLUG = "b1-removed";
  const manifest = (version: string, feed: boolean) => ({
    slug: SLUG,
    version,
    tier: 2,
    manifestFormat: 2,
    tables: {
      notes: {
        description: "notes.",
        columns: { body: "text" },
        direction: { adminOnly: { draft: true } },
      },
    },
    operations: [
      "add",
      "count",
      ...(feed ? ["feed"] : ["onChanges", "rebuild", "findings", "observe"]),
    ],
    requestedCapabilities: ["change_journal", "cms_admin", "page_output"],
    capabilityReasons: {
      change_journal: "Follow its notes",
      cms_admin: "The draft feed reads through it",
      page_output: "Read the staged pages",
    },
    capabilityConstraints: { cms_admin: { operations: ["modules.list"] } },
    ...(feed
      ? {
          contentFeed: {
            operation: "feed",
            subscriptions: [
              { name: "notes", feed: "draft", items: "ownRows", tables: ["notes"], lines: "main" },
            ],
          },
        }
      : {}),
  });
  const source = (version: string, feed: boolean) =>
    `export default {slug:"${SLUG}",version:"${version}",tier:2,operations:{
      add: async (ctx, args) => ctx.adminQuery.insert("notes", { body: args.body }),
      count: async (ctx) => ({ n: (await ctx.adminQuery.list("notes", { limit: 100 })).length }),
      ${feed ? "feed: async () => undefined," : "onChanges: async () => ({}), rebuild: async () => ({}), findings: async () => ({ findings: [] }), observe: async () => ({}),"}
    }};`;
  /** What main's release approved: the same artifact with the two fields #1843 removed. */
  const REMOVED = {
    changeConsumer: {
      operationName: "onChanges",
      rebuildOperationName: "rebuild",
      kinds: ["page"],
      ownTables: ["notes"],
      lines: "main",
    },
    auditFindingsOperation: "findings",
    pageOutputObserver: { operation: "observe" },
  };
  /** The superuser: approved artifacts and their receipts are immutable by trigger. */
  const superuserUrl = () => {
    const u = new URL("postgres://localhost/cms_admin");
    u.hostname = process.env.PGHOST ?? "localhost";
    u.port = process.env.POSTGRES_PORT as string;
    u.username = process.env.POSTGRES_USER as string;
    if (process.env.POSTGRES_PASSWORD) u.password = process.env.POSTGRES_PASSWORD;
    return u.toString();
  };
  const main: PluginInvocation = { origin: "worker", actorId: system.actorId };
  let pluginId = "";

  beforeAll(async () => {
    ({ pluginId } = await installExternal(manifest("1.0.0", false), source("1.0.0", false)));
    // The install as main left it: the approved artifact declares both
    // fields, and its receipts are bound to that artifact's digest.
    const su = new SQL(superuserUrl());
    try {
      await su.begin(async (tx) => {
        await tx.unsafe("SET LOCAL session_replication_role = replica");
        const [before] = (await tx`
          SELECT manifest_json, source_code FROM plugins WHERE id = ${pluginId}::uuid`) as {
          manifest_json: Record<string, unknown>;
          source_code: string;
        }[];
        if (!before) throw new Error("plugin row missing");
        await tx`UPDATE plugins SET manifest_json = manifest_json || ${JSON.stringify(REMOVED)}::text::jsonb
                 WHERE id = ${pluginId}::uuid`;
        const [after] =
          (await tx`SELECT manifest_json FROM plugins WHERE id = ${pluginId}::uuid`) as {
            manifest_json: Record<string, unknown>;
          }[];
        const from = externalArtifactDigest(before.manifest_json, before.source_code);
        const to = externalArtifactDigest(after?.manifest_json, before.source_code);
        await tx`UPDATE plugin_installation_versions
                 SET manifest_json = ${JSON.stringify(after?.manifest_json)}::text::jsonb, artifact_digest = ${to}
                 WHERE plugin_id = ${pluginId}::uuid AND artifact_digest = ${from}`;
        await tx`UPDATE plugin_capability_grants SET artifact_digest = ${to}
                 WHERE plugin_id = ${pluginId}::uuid AND artifact_digest = ${from}`;
        await tx`DELETE FROM plugin_errors WHERE plugin_slug = ${SLUG}`;
      });
    } finally {
      await su.end();
    }
    // The update: a new admin process of the release without the fields.
    resetPluginHost();
    resetPluginHostSync();
    await bootstrap({
      infra: { adapter, registry, lockPluginRow },
      pluginsRoot,
      systemActorId: system.actorId,
    });
  }, 120_000);

  it("runs, records what it runs without with the next step, and shows it in its health", async () => {
    expect(loadedPlugins.bySlug(SLUG)?.provenance).toBe("runtime-authored");
    await run(SLUG, "add", { body: "after the update" }, main);
    expect(await run<{ n: number }>(SLUG, "count", {}, main)).toEqual({ n: 1 });
    expect(pluginsRunningWithout().map((p) => [p.slug, p.removed])).toEqual([
      [SLUG, ["auditFindingsOperation", "changeConsumer", "pageOutputObserver"]],
    ]);
    const errors = await adapter.withAdminTransaction(system, (tx) =>
      tx.execute(sql`
        SELECT phase, error_class, message FROM plugin_errors WHERE plugin_slug = ${SLUG}`),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ phase: "register", error_class: "plugin" });
    const recorded = String((errors[0] as { message: string }).message);
    for (const part of [
      "changeConsumer",
      "auditFindingsOperation",
      "pageOutputObserver",
      "submit_plugin",
    ])
      expect(recorded).toContain(part);
    const got = (await call("plugins.get", { slug: SLUG })) as {
      plugin: {
        status: string;
        health: {
          state: string;
          runsWithout: { declarations: string[]; reason: string } | null;
          recentErrors: { message: string }[];
        };
      };
    };
    expect(got.plugin.status).toBe("active");
    expect(got.plugin.health.runsWithout?.declarations).toEqual([
      "auditFindingsOperation",
      "changeConsumer",
      "pageOutputObserver",
    ]);
    expect(got.plugin.health.runsWithout?.reason).toContain("Ship a version on the content feed");
    expect(got.plugin.health.recentErrors.map((e) => e.message)).toEqual([recorded]);
  }, 60_000);

  it("Publish live refuses while it stands, with the next step", async () => {
    const problems = await adapter.withAdminTransaction(system, (tx) => activePluginProblems(tx));
    const mine = problems.filter((p) => p.slug === SLUG);
    expect(mine).toMatchObject([{ slug: SLUG, kind: "runs_without" }]);
    const refusal = describePluginProblems(mine);
    expect(refusal).toContain("Publish live is blocked");
    expect(refusal).toContain("without part of its release");
    expect(refusal).toContain("submit_plugin");
  });

  it("its version on the content feed, approved by the Owner, clears it", async () => {
    await installExternal(manifest("1.0.1", true), source("1.0.1", true));
    expect(loadedPlugins.bySlug(SLUG)?.version).toBe("1.0.1");
    expect(pluginsRunningWithout()).toEqual([]);
    const problems = await adapter.withAdminTransaction(system, (tx) => activePluginProblems(tx));
    expect(problems.filter((p) => p.slug === SLUG)).toEqual([]);
    const got = (await call("plugins.get", { slug: SLUG })) as {
      plugin: { health: { runsWithout: unknown } };
    };
    expect(got.plugin.health.runsWithout).toBeNull();
    // Its notes came along: nothing was lost on the way.
    expect(await run<{ n: number }>(SLUG, "count", {}, main)).toEqual({ n: 1 });
  }, 120_000);
});
