// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — a site with one shipped plugin of manifest format 2, for the
 * integration tests that run it end to end on real Postgres: the admin
 * loads the plugin (provisioning its tables, running its legacy steps),
 * releases the site, then the gateway attaches it with the production
 * wiring (`handleRequest`, its own database identity, the mail hook). One
 * process plays both sides in turn, as the plugin host keeps one set of
 * loaded plugins: {@link ShippedPluginSite.admin} and
 * {@link ShippedPluginSite.gateway} switch between them.
 *
 * Mail goes to fake transports on both sides (`gatewaySent`, `adminSent`);
 * the admin's sender and the gateway's hook are the real ones, so the
 * mails are the declared ones, rendered, capped, ledgered and linked as in
 * production.
 *
 * Test support only: imported by tests, never by the gateway's server code.
 */

import {
  createAdminMailSender,
  drainProjectionOnce,
  registerAdminOps,
  releaseProjectionForTests,
  stagingPublicAdapter,
} from "@caelo-cms/admin-core";
import {
  bootstrap,
  bootstrapDispatchOnly,
  type EmailTransport,
  loadedPlugins,
  registerVisitorWriteHook,
  releaseManifestDigest,
  resetDispatchOnlyHost,
  resetPluginHost,
  runPluginCollect,
  runPluginOperation,
  unregisterVisitorWriteHook,
} from "@caelo-cms/plugin-host";
import {
  manifestFromDefinition,
  type PluginContextTier1,
  type PluginDefinition,
  type PluginInvocation,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { createGatewayMailHook } from "../src/mail/sender.js";
import { invalidateRateLimitSpecCache } from "../src/middleware/rate-limit.js";
import { dropPublishedState } from "../src/published-changes.js";
import {
  GATEWAY_DATABASE_ROLES,
  gatewayDatabaseUrls,
  gatewayMailLinks,
  handleRequest,
  invalidateGatewaySettings,
  setGatewayAdapter,
} from "../src/server.js";
import { registerTestLiveOrigin, TEST_LIVE_ORIGIN } from "../src/test-support.js";
import { requireAttached } from "./attached.js";

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";

/** The site's live address, where every mail link points. */
export const SITE = "https://shipped.example";

/** One mail a fake transport took. */
export interface SentMail {
  readonly to: string;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** What a visitor's call answered. */
export interface CallResult {
  readonly status: number;
  readonly data: unknown;
}

/** One visitor's cookies, by name. */
export type CookieJar = Map<string, string>;

/** Keep what a response's `Set-Cookie` headers set, and drop what they expire. */
function keepCookies(jar: CookieJar, response: Response): void {
  for (const header of response.headers.getSetCookie()) {
    const [pair = "", ...attributes] = header.split(";");
    const eq = pair.indexOf("=");
    if (eq < 1) continue;
    const name = pair.slice(0, eq).trim();
    const expired = attributes.some((a) => /^\s*max-age=0\s*$/i.test(a));
    if (expired) jar.delete(name);
    else jar.set(name, pair.slice(eq + 1).trim());
  }
}

/** A plugin definition as the harness loads it. */
export type ShippedDefinition = PluginDefinition<PluginContextTier1>;

/** The running site. */
export interface ShippedPluginSite {
  readonly gatewaySent: SentMail[];
  readonly adminSent: SentMail[];
  /** The plugin's id (its `plugins` row). */
  pluginId(): Promise<string>;
  /** The Owner approves `definition`'s manifest and capabilities, as after an update that changed them. */
  approve(definition: ShippedDefinition): Promise<void>;
  /** Load `definition` (default: the site's plugin) on the admin side. */
  admin(definition?: ShippedDefinition): Promise<void>;
  /** Freeze the main line and release it to both public databases (a Stage plus Publish live). */
  release(): Promise<void>;
  /**
   * The publisher's drain after an admin write (or the tick's backstop):
   * each public database gets the state its pointer names. No release.
   */
  drain(): Promise<void>;
  /** The run each environment's pointer names. */
  pointers(): Promise<Record<string, string>>;
  /** Attach the plugin to the live gateway. */
  gateway(): Promise<void>;
  /**
   * A visitor's POST to one of the plugin's operations, with a proof of
   * work unless `proof` is false; `jar` keeps the visitor's cookies (a
   * login's session) from one call to the next.
   */
  call(
    operation: string,
    body: Record<string, unknown>,
    opts?: { readonly proof?: boolean; readonly jar?: CookieJar },
  ): Promise<CallResult>;
  /** A mail client's one-click unsubscribe (RFC 8058) on a link of a mail. */
  oneClick(link: string): Promise<number>;
  /** An admin-side call of one of the plugin's operations. */
  run(operation: string, args: unknown, origin?: PluginInvocation["origin"]): Promise<unknown>;
  /** The collect tick, as if every table were due. */
  collect(): Promise<void>;
  /** Run `fn` on a database as the system, scoped to the plugin. */
  onAdmin<T>(fn: (tx: SQL) => Promise<T>): Promise<T>;
  onPublic<T>(fn: (tx: SQL) => Promise<T>): Promise<T>;
  /**
   * Epic #1893 — put one table of the loaded plugin back the way a
   * format-1 install held it, by SQL (format-1 plugins no longer load;
   * admin-core's `__tests__/fixtures/format-one-table.ts` is the same for
   * the admin's tests): no admin twin of that name, and in each public
   * database the old table as the format-1 emitter created it (`id uuid
   * PRIMARY KEY` plus `columns`), with row security on the plugin and the
   * rows each database held. The provisioning digests go, so the next
   * {@link admin} runs the legacy step and the DDL.
   */
  formatOne(
    table: string,
    columns: string,
    rows: { readonly live: readonly object[]; readonly staging: readonly object[] },
  ): Promise<void>;
  /** Put back what the site changed and drop the plugin. */
  restore(): Promise<void>;
}

/** The database URLs of the test environment. */
export interface TestDatabaseUrls {
  readonly admin: string;
  readonly publicAdmin: string;
  readonly publicGateway: string;
  readonly stagingAdmin: string;
}

function fakeTransport(into: SentMail[]): EmailTransport {
  return {
    send: async (m) => {
      into.push({
        to: m.to,
        subject: m.subject,
        html: m.html,
        text: m.text ?? "",
        headers: { ...(m.headers ?? {}) },
      });
      return { messageId: `fake-${into.length}` };
    },
  };
}

/**
 * Drops everything a plugin of `slug` left: its schemas in the three
 * databases, its rows in core's tables.
 */
export async function dropShippedPlugin(urls: TestDatabaseUrls, slug: string): Promise<void> {
  const schema = `plugin_${slug.replaceAll("-", "_")}`;
  for (const url of [urls.admin, urls.publicAdmin, urls.stagingAdmin])
    await system(url, null, (tx) => tx.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`));
  await system(urls.admin, null, async (tx) => {
    const of = tx`SELECT id FROM plugins WHERE slug = ${slug}`;
    await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${schema}`;
    await tx`DELETE FROM plugin_collect_state WHERE plugin_id IN (${of})`;
    await tx`DELETE FROM audit_events WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (${of}))`;
    await tx`DELETE FROM site_snapshots WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (${of}))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (${of})`;
    await tx`DELETE FROM list_types WHERE plugin_id IN (${of})`;
    await tx`DELETE FROM plugins WHERE slug = ${slug}`;
  });
}

/** Run `fn` as the system on `url`, scoped to the plugin when `pluginId` is set. */
async function system<T>(
  url: string,
  pluginId: string | null,
  fn: (tx: SQL) => Promise<T>,
): Promise<T> {
  const conn = new SQL(url);
  try {
    return (await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      if (pluginId) await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await conn.end();
  }
}

/** Builds the site around `definition`; the plugin is not loaded yet. */
export async function prepareShippedPluginSite(
  urls: TestDatabaseUrls,
  definition: ShippedDefinition,
): Promise<ShippedPluginSite> {
  const slug = definition.slug;
  const staging = stagingPublicAdapter(urls.stagingAdmin);
  const adminAdapter = new DatabaseAdapter({
    adminDatabaseUrl: urls.admin,
    publicDatabaseUrl: urls.publicAdmin,
  });
  const gatewaySent: SentMail[] = [];
  const adminSent: SentMail[] = [];
  let adminRegistry = new OperationRegistry();
  let gatewayAdapter: DatabaseAdapter | null = null;
  let id: string | null = null;
  const proxyHopsBefore = process.env.CAELO_TRUSTED_PROXY_HOPS;
  process.env.CAELO_TRUSTED_PROXY_HOPS = "1";

  // What the site changes, to put back: its name and address, the mail
  // settings of both sides, the proof of work (cheap here).
  const saved = await system(urls.admin, null, async (tx) => {
    const [d] = (await tx`SELECT site_name, site_base_url FROM site_defaults WHERE id = 1`) as {
      site_name: string | null;
      site_base_url: string | null;
    }[];
    const [g] = (await tx`SELECT from_address, key_transport FROM gateway_mail_config
                          WHERE environment = 'live'`) as {
      from_address: string | null;
      key_transport: string | null;
    }[];
    const [e] = (await tx`SELECT transport, from_address, config_json::text AS config_json
                          FROM email_config WHERE id = 1`) as {
      transport: string;
      from_address: string | null;
      config_json: string;
    }[];
    const [c] =
      (await tx`SELECT captcha_pow_target_prefix AS p FROM site_settings WHERE id = 1`) as {
        p: string;
      }[];
    await tx`UPDATE site_defaults SET site_name = 'Shipped Example', site_base_url = ${SITE} WHERE id = 1`;
    await tx`UPDATE gateway_mail_config SET from_address = 'noreply@shipped.example',
             key_transport = 'resend', key_set_at = now() WHERE environment = 'live'`;
    await tx`UPDATE email_config SET transport = 'resend', from_address = 'noreply@shipped.example',
             config_json = '{"apiKey":"re_test_key"}' WHERE id = 1`;
    await tx`UPDATE site_settings SET captcha_pow_target_prefix = '0' WHERE id = 1`;
    return { d: d ?? null, g: g ?? null, e: e ?? null, captcha: c?.p ?? "000fff" };
  });
  await registerTestLiveOrigin(urls.admin);

  const mailLinkKey = async (): Promise<string | null> =>
    system(urls.admin, null, async (tx) => {
      const rows = (await tx`SELECT mail_link_key FROM site_settings WHERE id = 1`) as {
        mail_link_key: string | null;
      }[];
      return rows[0]?.mail_link_key ?? null;
    });

  const pluginId = async (): Promise<string> => {
    if (id) return id;
    const rows = await system(
      urls.admin,
      null,
      (tx) => tx`SELECT id::text AS id FROM plugins WHERE slug = ${slug}`,
    );
    const found = (rows as { id: string }[])[0]?.id;
    if (!found) throw new Error(`no plugins row for ${slug}: load it with admin() first`);
    id = found;
    return found;
  };

  const admin = async (def: ShippedDefinition = definition): Promise<void> => {
    resetDispatchOnlyHost();
    resetPluginHost();
    adminRegistry = new OperationRegistry();
    registerAdminOps(adminRegistry);
    const sender = createAdminMailSender({
      registry: adminRegistry,
      adapter: adminAdapter,
      transport: async () => fakeTransport(adminSent),
    });
    const report = await bootstrap({
      infra: {
        adapter: adminAdapter,
        stagingAdapter: staging,
        registry: adminRegistry,
        mailLinks: async () => ({ key: await mailLinkKey(), environment: "live" }),
        mailSender: sender.sender,
      },
      pluginsRoot: "/dev/null/unused",
      systemActorId: SYSTEM_ACTOR_ID,
      testPlugins: [{ definition: def }],
    });
    if (report.failed.length > 0)
      throw new Error(`${def.slug} did not load: ${JSON.stringify(report.failed)}`);
    if (report.loaded.length !== 1)
      throw new Error(`${def.slug} is not running: ${JSON.stringify(report.inactive)}`);
  };

  const release = async (): Promise<void> => {
    await releaseProjectionForTests(adminAdapter, staging, undefined, "as-loaded");
    dropPublishedState();
    invalidateGatewaySettings();
    invalidateRateLimitSpecCache();
  };

  const drain = async (): Promise<void> => {
    await drainProjectionOnce(adminAdapter, staging);
    dropPublishedState();
    invalidateGatewaySettings();
    invalidateRateLimitSpecCache();
  };

  const gateway = async (): Promise<void> => {
    resetPluginHost();
    if (!gatewayAdapter) {
      const gw = gatewayDatabaseUrls({
        PUBLIC_DATABASE_URL: urls.publicGateway,
        CAELO_GATEWAY_ENVIRONMENT: "live",
      });
      gatewayAdapter = new DatabaseAdapter({
        adminDatabaseUrl: null,
        publicDatabaseUrl: gw.public,
        expectedRoles: GATEWAY_DATABASE_ROLES,
      });
      await gatewayAdapter.verifyRoles();
      const adapter = gatewayAdapter;
      registerVisitorWriteHook(
        "mail",
        createGatewayMailHook({
          adapter,
          environment: "live",
          pluginOf: (s) => loadedPlugins.bySlug(s),
          readKey: async () => ({
            ok: true,
            key: { transport: "resend", apiKey: "re_test_0123456789" },
          }),
          transportFor: () => fakeTransport(gatewaySent),
          blockFloorMs: 0,
        }),
      );
    }
    setGatewayAdapter(gatewayAdapter);
    invalidateGatewaySettings();
    invalidateRateLimitSpecCache();
    dropPublishedState();
    const registry = new OperationRegistry();
    const report = await bootstrapDispatchOnly({
      infra: { adapter: gatewayAdapter, registry, mailLinks: gatewayMailLinks },
      pluginsRoot: "/dev/null/unused",
      systemActorId: SYSTEM_ACTOR_ID,
      testPlugins: [{ definition }],
    });
    if (report.failed.length > 0)
      throw new Error(`the gateway did not attach ${slug}: ${JSON.stringify(report)}`);
    requireAttached(report, [slug]);
  };

  let client = 0;
  const headers = (): Record<string, string> => {
    client++;
    return {
      "Content-Type": "application/json",
      Origin: TEST_LIVE_ORIGIN,
      "X-Forwarded-For": `198.51.${Math.floor(client / 250) % 250}.${client % 250}`,
    };
  };

  const proofOf = async (scope: string): Promise<{ challenge: string; nonce: string }> => {
    const r = await handleRequest(
      new Request(`http://localhost/api/captcha/challenge?for=${scope}`, { headers: headers() }),
    );
    if (r.status !== 200) throw new Error(`no proof-of-work challenge for ${scope}: ${r.status}`);
    const { challenge, target } = (
      (await r.json()) as { data: { challenge: string; target: string } }
    ).data;
    for (let nonce = 0; ; nonce++)
      if (
        new Bun.CryptoHasher("sha256")
          .update(`${challenge}|${scope}|${nonce}`)
          .digest("hex")
          .startsWith(target)
      )
        return { challenge, nonce: String(nonce) };
  };

  return {
    gatewaySent,
    adminSent,
    pluginId,
    async approve(def) {
      const m = manifestFromDefinition(def);
      await system(urls.admin, null, async (tx) => {
        await tx`UPDATE plugins SET status = 'active',
          approved_capabilities = ARRAY(SELECT jsonb_array_elements_text(
            (${JSON.stringify(m.requestedCapabilities ?? [])}::text)::jsonb)),
          approved_manifest_digest = ${releaseManifestDigest(m)}
          WHERE slug = ${def.slug}`;
      });
    },
    admin,
    release,
    drain,
    async pointers() {
      const rows = (await system(
        urls.admin,
        null,
        (tx) =>
          tx`SELECT environment, run_id::text AS run_id FROM projection_release_pointers ORDER BY environment`,
      )) as { environment: string; run_id: string }[];
      return Object.fromEntries(rows.map((r) => [r.environment, r.run_id]));
    },
    gateway,
    async call(operation, body, opts = {}) {
      const captcha =
        opts.proof === false ? {} : { _caelo_captcha: await proofOf(`${slug}.${operation}`) };
      const jar = opts.jar;
      const cookie =
        jar && jar.size > 0
          ? { Cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") }
          : {};
      const r = await handleRequest(
        new Request(`http://localhost/api/plugin/${slug}/${operation}`, {
          method: "POST",
          headers: { ...headers(), ...cookie },
          body: JSON.stringify({ ...body, ...captcha }),
        }),
      );
      if (jar) keepCookies(jar, r);
      const json = (await r.json()) as { data?: unknown; error?: unknown };
      return { status: r.status, data: json.data ?? json.error };
    },
    async oneClick(link) {
      const url = new URL(link);
      const r = await handleRequest(
        new Request(`http://localhost${url.pathname}${url.search}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "X-Forwarded-For": "203.0.113.77, 34.120.0.1",
          },
          body: "List-Unsubscribe=One-Click",
        }),
      );
      return r.status;
    },
    async run(operation, args, origin = "owner-panel") {
      const r = await runPluginOperation({
        pluginSlug: slug,
        operationName: operation,
        args,
        invocation: { origin, actorId: SYSTEM_ACTOR_ID } as PluginInvocation,
      });
      if (!r.ok) throw new Error(`${slug}.${operation}: ${JSON.stringify(r.error)}`);
      return r.value;
    },
    async collect() {
      const r = await runPluginCollect(
        { adapter: adminAdapter, registry: adminRegistry, stagingAdapter: staging },
        // Every table due: an hour past any collect this run made.
        {
          deadline: Date.now() + 60_000,
          now: () => new Date(Date.now() + 2 * 60 * 60 * 1000),
        },
      );
      if (r.failures.length > 0) throw new Error(r.failures.join("; "));
    },
    async onAdmin(fn) {
      return system(urls.admin, await pluginId(), fn);
    },
    async onPublic(fn) {
      return system(urls.publicAdmin, await pluginId(), fn);
    },
    async formatOne(table, columns, rows) {
      const id = await pluginId();
      const schema = `plugin_${slug.replaceAll("-", "_")}`;
      const fq = `"${schema}"."${table}"`;
      await system(urls.admin, id, async (tx) => {
        await tx.unsafe(`DROP TABLE IF EXISTS ${fq}`);
        await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${schema}`;
      });
      const scope = `caelo_setting_is('caelo.plugin_id', '${id}')`;
      for (const [url, held] of [
        [urls.publicAdmin, rows.live],
        [urls.stagingAdmin, rows.staging],
      ] as const)
        await system(url, id, async (tx) => {
          await tx.unsafe(`DROP TABLE IF EXISTS ${fq}`);
          await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${schema}`;
          await tx.unsafe(`
            CREATE TABLE ${fq} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ${columns});
            ALTER TABLE ${fq} ENABLE ROW LEVEL SECURITY;
            ALTER TABLE ${fq} FORCE ROW LEVEL SECURITY;
            CREATE POLICY "${schema}_${table}_plugin_scope" ON ${fq}
              USING (${scope}) WITH CHECK (${scope});`);
          if (held.length > 0)
            await tx.unsafe(
              `INSERT INTO ${fq} SELECT * FROM jsonb_populate_recordset(NULL::${fq}, ($1::text)::jsonb)`,
              [JSON.stringify(held)],
            );
        });
    },
    async restore() {
      unregisterVisitorWriteHook("mail");
      resetDispatchOnlyHost();
      resetPluginHost();
      const s = saved;
      await system(urls.admin, null, async (tx) => {
        await tx`UPDATE site_defaults SET site_name = ${s.d?.site_name ?? null},
                 site_base_url = ${s.d?.site_base_url ?? null} WHERE id = 1`;
        await tx`UPDATE gateway_mail_config SET from_address = ${s.g?.from_address ?? null},
                 key_transport = ${s.g?.key_transport ?? null},
                 key_set_at = CASE WHEN ${s.g?.key_transport ?? null}::text IS NULL THEN NULL ELSE key_set_at END
                 WHERE environment = 'live'`;
        await tx`UPDATE email_config SET transport = ${s.e?.transport ?? "none"},
                 from_address = ${s.e?.from_address ?? null},
                 config_json = (${s.e?.config_json ?? "{}"}::text)::jsonb WHERE id = 1`;
        await tx`UPDATE site_settings SET captcha_pow_target_prefix = ${s.captcha} WHERE id = 1`;
        await tx`DELETE FROM public_mail_deliveries WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${slug})`;
      });
      await system(urls.publicAdmin, null, async (tx) => {
        await tx`DELETE FROM gateway_mail_deliveries WHERE plugin_id IN (${id ?? "00000000-0000-0000-0000-000000000000"}::uuid)`;
      });
      await dropShippedPlugin(urls, slug);
      await drainProjectionOnce(adminAdapter, staging);
      if (proxyHopsBefore === undefined) delete process.env.CAELO_TRUSTED_PROXY_HOPS;
      else process.env.CAELO_TRUSTED_PROXY_HOPS = proxyHopsBefore;
      await gatewayAdapter?.close();
      await adminAdapter.close();
      await staging.close();
    },
  };
}
