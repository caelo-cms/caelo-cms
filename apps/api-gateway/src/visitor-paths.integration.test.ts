// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #634 — the visitor paths that failed for every visitor once the
 * gateway ran as `gateway_role` (#613): comments `submit`, whose
 * `ctx.captcha.requireProof` accepted only the literal "dev" token in
 * production, so a visitor whose proof the gateway had verified was still
 * refused.
 *
 * Drives each path through `handleRequest` exactly as production wires it
 * since #635: public_role on cms_public and no cms_admin login at all, the
 * registry from `registerGatewayOperations`, the real comments plugin
 * attached by the dispatch-only host.
 *
 * Epic #1893 — comments 2.0 (manifest format 2): a visitor's comment lands
 * in the outside twin of the plugin's collect table, the gateway can read
 * none back, and the admin collects it into the moderation queue. The
 * approved comments are page data in the HTML: the visitor read
 * `list_approved` is gone. Core's published comment set (`comment_archive`
 * → `published_comments`) still exists until the epic's final step; the
 * adversarial block keeps proving only approved comments cross there.
 *
 * Core A/B testing is gone (epic #676, migration 0259): the gateway serves
 * no `/api/variant*` route and its registry holds no experiment operation.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  drainProjectionOnce,
  registerAdminOps,
  releaseProjectionForTests,
  stagingPublicAdapter,
} from "@caelo-cms/admin-core";
import commentsPlugin from "@caelo-cms/plugin-comments";
import {
  bootstrap,
  bootstrapDispatchOnly,
  collectNow,
  registerCollectOps,
  registerGatewayOperations,
  resetDispatchOnlyHost,
  resetPluginHost,
} from "@caelo-cms/plugin-host";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import { invalidateRateLimitSpecCache } from "./middleware/rate-limit.js";
import {
  GATEWAY_DATABASE_ROLES,
  gatewayDatabaseUrls,
  handleRequest,
  invalidateGatewaySettings,
  setGatewayAdapter,
} from "./server.js";
import { registerTestLiveOrigin, TEST_LIVE_ORIGIN, withErrorLog } from "./test-support.js";

/** #1329 — the admin's adapter on the staging twin of cms_public. */
const STAGING_ADAPTER = stagingPublicAdapter(process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL ?? "");

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_ADMIN_URL || !PUBLIC_URL) {
  throw new Error(
    "ADMIN_DATABASE_URL, PUBLIC_ADMIN_DATABASE_URL and PUBLIC_DATABASE_URL are required",
  );
}

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const P = "t634";

let adminAdapter: DatabaseAdapter;
let gatewayAdapter: DatabaseAdapter;
let pageId = "";
let commentsId = "";
let savedCaptcha: { provider: string; prefix: string } | null = null;

async function asAdmin<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const conn = new SQL(ADMIN_URL as string);
  try {
    return (await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await conn.end();
  }
}

async function cleanup(): Promise<void> {
  resetPluginHost();
  resetDispatchOnlyHost();
  await asAdmin(async (tx) => {
    await tx`DELETE FROM comment_archive WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE ${`${P}-%`})`;
    await tx`DELETE FROM pages WHERE slug LIKE ${`${P}-%`}`;
    await tx`DELETE FROM audit_events WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'comments'))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'comments')`;
    await tx`DELETE FROM plugin_schema_migrations WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'comments')`;
    await tx`DELETE FROM plugins WHERE slug = 'comments'`;
  });
  await asAdmin((tx) => tx.unsafe("DROP SCHEMA IF EXISTS plugin_comments CASCADE"));
  for (const url of [PUBLIC_ADMIN_URL, process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL]) {
    const pub = new SQL(url as string);
    try {
      await pub.unsafe("DROP SCHEMA IF EXISTS plugin_comments CASCADE");
    } finally {
      await pub.end();
    }
  }
}

async function setCaptcha(provider: "off" | "pow"): Promise<void> {
  // One hex digit keeps the proof cheap to compute in a test.
  await asAdmin(async (tx) => {
    await tx`UPDATE site_settings SET captcha_provider = ${provider}, captcha_pow_target_prefix = '0' WHERE id = 1`;
  });
  await publish();
}

/** The admin's outbox drain (#635): publish what changed, then the gateway drops its caches. */
async function publish(): Promise<void> {
  await drainProjectionOnce(adminAdapter, STAGING_ADAPTER);
  invalidateGatewaySettings();
}

let clientIp = 0;

/** A visitor POST from its own client IP (cookie-less requests share an IP bucket). */
function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  clientIp++;
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: TEST_LIVE_ORIGIN,
      "X-Forwarded-For": `203.0.113.${clientIp % 250}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function expectStatus(r: Response, status: number): Promise<void> {
  if (r.status !== status) {
    throw new Error(`expected HTTP ${status}, got ${r.status}: ${await r.clone().text()}`);
  }
}

/** Fetch a challenge from the gateway and solve it, as the component kit does. */
async function solvedProof(
  scope = "comments.submit",
): Promise<{ challenge: string; nonce: string }> {
  const c = await handleRequest(
    new Request("http://localhost/api/captcha/challenge", {
      headers: { "X-Forwarded-For": "203.0.113.251" },
    }),
  );
  await expectStatus(c, 200);
  const { challenge, target } = (
    (await c.json()) as { data: { challenge: string; target: string } }
  ).data;
  for (let nonce = 0; ; nonce++) {
    const hex = new Bun.CryptoHasher("sha256")
      .update(`${challenge}|${scope}|${nonce}`)
      .digest("hex");
    if (hex.startsWith(target)) return { challenge, nonce: String(nonce) };
  }
}

beforeAll(async () => {
  // Behind one proxy (self-hosted Caddy sets X-Forwarded-For to its peer).
  process.env.CAELO_TRUSTED_PROXY_HOPS = "1";
  await cleanup();
  savedCaptcha = await asAdmin(async (tx) => {
    const [row] =
      (await tx`SELECT captcha_provider AS provider, captcha_pow_target_prefix AS prefix FROM site_settings WHERE id = 1`) as {
        provider: string;
        prefix: string;
      }[];
    return row ?? null;
  });

  // --- Admin side: the comments plugin registered + provisioned, a page,
  // approved + rejected comments. ---
  adminAdapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  // The admin's operations: they set the module template check the
  // loader runs on comments' template.
  const adminRegistry = new OperationRegistry();
  registerAdminOps(adminRegistry);
  const adminReport = await bootstrap({
    infra: {
      adapter: adminAdapter,
      stagingAdapter: STAGING_ADAPTER,
      registry: adminRegistry,
    },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: commentsPlugin }],
  });
  expect(adminReport.failed).toEqual([]);
  commentsId = (
    (await asAdmin((tx) => tx`SELECT id::text AS id FROM plugins WHERE slug = 'comments'`)) as {
      id: string;
    }[]
  )[0]?.id as string;
  resetPluginHost();

  await asAdmin(async (tx) => {
    // A seeded template exactly one page type lists, so the page-type
    // trigger can default it. "LIMIT 1" alone picked whatever template the
    // plan reached first, and under the query index gate (#1293) that was
    // sometimes one of two page types' templates.
    const [tpl] = (await tx`
      SELECT t.id::text AS id FROM templates t
       WHERE t.deleted_at IS NULL
         AND (SELECT count(*) FROM page_types pt
               WHERE pt.deleted_at IS NULL AND pt.chat_branch_id IS NULL
                 AND pt.definition->'templates' ? t.id::text) = 1
       ORDER BY t.slug LIMIT 1`) as { id: string }[];
    if (!tpl) throw new Error("no seeded template");
    const [page] = (await tx`
      INSERT INTO pages (slug, title, template_id, current_path, page_type_confirmed)
      VALUES (${`${P}-page`}, 'Comments page', ${tpl.id}::uuid, ${`/${P}-page`}, true)
      RETURNING id::text AS id`) as { id: string }[];
    pageId = page?.id ?? "";
    await tx`
      INSERT INTO comment_archive (public_row_id, page_id, author_name, content, status, submitted_at)
      VALUES (gen_random_uuid(), ${pageId}::uuid, 'Ada', 'Lovely post', 'approved', now() - interval '1 hour'),
             (gen_random_uuid(), ${pageId}::uuid, 'Spammer', 'buy now', 'spam', now()),
             (gen_random_uuid(), ${pageId}::uuid, 'Troll', 'rejected text', 'rejected', now())`;
  });
  // The migration job / admin boot publish (#635), approved comments included.
  await registerTestLiveOrigin(ADMIN_URL as string);
  // #1329 — the registry follows the release: published once released.
  await releaseProjectionForTests(
    adminAdapter,
    STAGING_ADAPTER,
    // Format 2: comments publishes no table of its own.
    new Map([[commentsPlugin.slug, null]]),
  );

  // --- Gateway side: production wiring. ---
  const urls = gatewayDatabaseUrls({
    PUBLIC_DATABASE_URL: PUBLIC_URL,
    CAELO_GATEWAY_ENVIRONMENT: "live",
  });
  gatewayAdapter = new DatabaseAdapter({
    adminDatabaseUrl: null,
    publicDatabaseUrl: urls.public,
    expectedRoles: GATEWAY_DATABASE_ROLES,
  });
  await gatewayAdapter.verifyRoles();
  const registry = new OperationRegistry();
  registerGatewayOperations(registry);
  setGatewayAdapter(gatewayAdapter);
  invalidateGatewaySettings();
  invalidateRateLimitSpecCache();
  const report = await bootstrapDispatchOnly({
    infra: { adapter: gatewayAdapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: commentsPlugin }],
  });
  expect(report.failed).toEqual([]);
  expect(report.loaded.map((p) => p.slug)).toEqual(["comments"]);
});

afterAll(async () => {
  await asAdmin(async (tx) => {
    await tx`UPDATE site_settings SET captcha_provider = ${savedCaptcha?.provider ?? "pow"},
             captcha_pow_target_prefix = ${savedCaptcha?.prefix ?? "000fff"} WHERE id = 1`;
  });
  await publish();
  await cleanup();
  await gatewayAdapter.close();
  await adminAdapter.close();
});

describe("core A/B testing is gone (epic #676)", () => {
  it("answers 404 for the former /api/variant.js and /api/variant/assign routes", async () => {
    const script = await handleRequest(new Request("http://localhost/api/variant.js"));
    await expectStatus(script, 404);
    expect(script.headers.get("set-cookie")).toBeNull();
    const assign = await handleRequest(post("/api/variant/assign?exp=anything", {}));
    await expectStatus(assign, 404);
    expect(assign.headers.get("set-cookie")).toBeNull();
  });
});

describe("comments 2.0 has no visitor read (epic #1893)", () => {
  it("refuses the former list_approved: the approved comments are in the page's HTML", async () => {
    const r = await handleRequest(post("/api/plugin/comments/list_approved", { pageId }));
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
    expect(await r.text()).not.toContain("Lovely post");
  });
});

/** The outside twin's rows of the collect table, read as the publisher (never the gateway). */
async function outsideComments(): Promise<Record<string, unknown>[]> {
  const conn = new SQL(PUBLIC_ADMIN_URL as string);
  try {
    return (await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx`SELECT set_config('caelo.plugin_id', ${commentsId}, true)`;
      return tx`SELECT * FROM plugin_comments.comments ORDER BY created_at`;
    })) as Record<string, unknown>[];
  } finally {
    await conn.end();
  }
}

describe("comments submit: ctx.captcha.requireProof follows the gateway's verdict (#634)", () => {
  it("succeeds for a visitor whose proof the gateway verified", async () => {
    await setCaptcha("pow");
    const proof = await solvedProof();
    const r = await handleRequest(
      post("/api/plugin/comments/submit", {
        pageId,
        authorName: "Grace",
        content: "Great read",
        _caelo_captcha: proof,
      }),
    );
    await expectStatus(r, 200);
    expect(((await r.json()) as { data: { status: string } }).data.status).toBe("pending");
    // Epic #1893 — outside, the row holds what the visitor wrote and nothing else.
    const outside = await outsideComments();
    expect(outside).toHaveLength(1);
    expect(outside[0]).toMatchObject({
      page_id: pageId,
      author_name: "Grace",
      content: "Great read",
    });
    expect(Object.keys(outside[0] ?? {})).not.toContain("status");
  });

  it("is collected into the admin's moderation queue as a live comment without a decision (epic #1893)", async () => {
    const registry = new OperationRegistry();
    registerCollectOps(registry);
    const decl = commentsPlugin.tables?.comments;
    if (!decl) throw new Error("comments declares no comments table");
    const r = await collectNow(
      { adapter: adminAdapter, stagingAdapter: STAGING_ADAPTER, registry },
      { pluginId: commentsId, slug: "comments" },
      "comments",
      decl,
      "comments",
    );
    expect(r.collected).toBe(1);
    expect(await outsideComments()).toEqual([]);
    const rows = await asAdmin(async (tx) => {
      await tx`SELECT set_config('caelo.plugin_id', ${commentsId}, true)`;
      return tx`SELECT author_name, content, status, environment FROM plugin_comments.comments`;
    });
    expect(rows).toEqual([
      { author_name: "Grace", content: "Great read", status: null, environment: "live" },
    ]);
  });

  it("refuses a submission without a proof, even with the old 'dev' token", async () => {
    await setCaptcha("pow");
    const { value: r, log } = await withErrorLog(() =>
      handleRequest(
        post("/api/plugin/comments/submit", {
          pageId,
          authorName: "Bot",
          content: "spam",
          captchaToken: "dev",
        }),
      ),
    );
    // #1332 — dispatch refuses it before the plugin runs: comments.submit
    // declares the default `captcha: "required"`; the reason is logged.
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: { kind: string } }).error.kind).toBe("CaptchaRequired");
    expect(log).toContain("captcha proof");
  });

  it("refuses a forged proof at the gateway", async () => {
    await setCaptcha("pow");
    const r = await handleRequest(
      post("/api/plugin/comments/submit", {
        pageId,
        authorName: "Bot",
        content: "spam",
        _caelo_captcha: { challenge: "f".repeat(32), nonce: "0" },
      }),
    );
    await expectStatus(r, 403);
  });

  it("refuses a replayed proof", async () => {
    await setCaptcha("pow");
    const proof = await solvedProof();
    const body = { pageId, authorName: "Grace", content: "once", _caelo_captcha: proof };
    await expectStatus(await handleRequest(post("/api/plugin/comments/submit", body)), 200);
    await expectStatus(await handleRequest(post("/api/plugin/comments/submit", body)), 403);
  });

  it("accepts a submission without a proof when the Owner turned the captcha off", async () => {
    await setCaptcha("off");
    const r = await handleRequest(
      post("/api/plugin/comments/submit", { pageId, authorName: "Lin", content: "no captcha" }),
    );
    await expectStatus(r, 200);
  });
});

describe("only approved comments cross to the public side (#634, #635, adversarial)", () => {
  /** Run `query` as public_role (the gateway's login); resolve to its rows, or the error message. */
  async function attempt(
    query: ReturnType<typeof sql>,
    actorKind: "system" | "plugin" = "system",
  ): Promise<unknown[] | string> {
    try {
      return await gatewayAdapter.withPublicTransaction(
        { actorId: SYSTEM_ACTOR_ID, actorKind, requestId: "t634" },
        async (tx) => (await tx.execute(query)) as unknown as unknown[],
      );
    } catch (e) {
      const err = e as { message?: string; cause?: { message?: string } };
      return `${err.message ?? ""} ${err.cause?.message ?? ""}`;
    }
  }

  it("sees the approved comment only, and cannot write the published set", async () => {
    const rows = await attempt(
      sql`SELECT author_name FROM published_comments WHERE page_id = ${pageId}::uuid`,
      "plugin",
    );
    expect(rows).toEqual([{ author_name: "Ada" }]);
    expect(
      await attempt(
        sql`INSERT INTO published_comments (id, public_row_id, page_id, author_name, content, submitted_at, archived_at)
            VALUES (gen_random_uuid(), gen_random_uuid(), ${pageId}::uuid, 'x', 'y', now(), now())`,
        "plugin",
      ),
    ).toMatch(/permission denied/);
    expect(await attempt(sql`UPDATE published_comments SET content = 'x'`, "plugin")).toMatch(
      /permission denied/,
    );
  });

  it("reads no comment of the plugin's collect table back and cannot set a status (epic #1893)", async () => {
    expect(await attempt(sql`SELECT content FROM plugin_comments.comments`, "plugin")).toMatch(
      /permission denied/,
    );
    expect(
      await attempt(
        sql`INSERT INTO plugin_comments.comments (page_id, author_name, content, status)
            VALUES (${pageId}::uuid, 'x', 'y', 'approved')`,
        "plugin",
      ),
    ).toMatch(/permission denied|does not exist/);
    expect(await attempt(sql`DELETE FROM plugin_comments.comments`, "plugin")).toMatch(
      /permission denied/,
    );
  });

  it("there is no authoring table to reach on its connection", async () => {
    expect(await attempt(sql`SELECT id FROM pages LIMIT 1`)).toMatch(/does not exist/);
    expect(await attempt(sql`SELECT id FROM comment_archive LIMIT 1`)).toMatch(/does not exist/);
  });

  it("the registry holds only the gateway's operations — a plugin cannot reach the archive write", async () => {
    const registry = new OperationRegistry();
    registerGatewayOperations(registry);
    expect([...registry.names()].sort()).toEqual(["comment_archive.list_for_page"]);
  });
});
