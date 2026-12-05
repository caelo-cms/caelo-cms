// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — a format-2 plugin's public operations on the gateway, on
 * real Postgres as `public_role`: runs read each table where its direction
 * says (released rows, the outside twin), an insert's values and a
 * `fields` column are checked before the database sees them, the door
 * answers `TooManyToday`, and the visitor-auth and double-opt-in blocks
 * work over both tables, looking rows up by hash only and naming their
 * mails on the hook event.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  aiChatOperationManifest,
  definePlugin,
  type PluginContextTier1,
  type PluginTables,
  type PublicOperationDef,
  runTablesOf,
  sha256HexOf,
  visitorAuthInputs,
  z,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { type PluginHostInfra, setHostInfra } from "../dispatch.js";
import { bootstrap, loadedPlugins, resetPluginHost, runPluginOperation } from "../index.js";
import { setPublishedVisitorConfigReader } from "../published-visitor-config.js";
import {
  registerVisitorWriteHook,
  unregisterVisitorWriteHook,
  type VisitorWriteEvent,
} from "../visitor-write-hooks.js";
import { collectSources, drainTable } from "./collect.js";
import { registerCollectOps } from "./collect-ops.js";
import { recordVisitorQuestion } from "./visitor-question.js";

const SLUG = "t1893-gate";
const SCHEMA = "plugin_t1893_gate";
const actorId = "00000000-0000-0000-0000-00000000ffff";
const FORM_ID = "6f1c2a52-3c1e-4a7e-9d43-3a9a1b0c0d01";

const both = (checks: Record<string, unknown>) => ({ both: { within: "1h", checks } });
const until = { until: "expires_at" } as const;

const TABLES = {
  auth_config: {
    description: "Sign-up settings.",
    columns: { signup_open: "bool", password_min_length: "int" },
    direction: { publish: { when: "release", columns: ["signup_open", "password_min_length"] } },
  },
  accounts: {
    description: "Visitor accounts.",
    columns: {
      email: "email",
      email_hash: "hash",
      password_hash: "hash",
      confirmed_at: "timestamp_nullable",
      blocked: "bool",
    },
    direction: both({
      email_hash: "row",
      password_hash: "row",
      confirmed_at: "row",
      blocked: "row",
    }),
    visitors: {
      insert: ["email", "email_hash", "password_hash"],
      update: ["password_hash", "confirmed_at"],
    },
    team: { update: ["blocked"], delete: true },
    retention: { live: "forever" },
    dailyCap: 1000,
    indexes: [{ columns: ["email_hash"], unique: true, outside: true }],
  },
  sessions: {
    description: "Visitor sessions.",
    columns: { account_id: "uuid", token_hash: "hash", expires_at: "timestamp" },
    direction: both({ account_id: until, token_hash: until, expires_at: until }),
    visitors: { insert: ["account_id", "token_hash", "expires_at"], delete: true },
    retention: { live: "30d" },
    dailyCap: 1000,
    indexes: [
      { columns: ["token_hash"], outside: true },
      { columns: ["account_id"], outside: true },
    ],
  },
  reset_tokens: {
    description: "Password reset links.",
    columns: {
      account_id: "uuid",
      token_hash: "hash",
      expires_at: "timestamp",
      used_at: "timestamp_nullable",
    },
    direction: both({ account_id: until, token_hash: until, expires_at: until, used_at: until }),
    visitors: { insert: ["account_id", "token_hash", "expires_at"], update: ["used_at"] },
    retention: { live: "30d" },
    dailyCap: 1000,
    indexes: [{ columns: ["token_hash"], outside: true }],
  },
  verification_tokens: {
    description: "Verification links.",
    columns: {
      account_id: "uuid",
      token_hash: "hash",
      password_hash: "hash",
      expires_at: "timestamp",
      used_at: "timestamp_nullable",
    },
    direction: both({
      account_id: until,
      token_hash: until,
      password_hash: until,
      expires_at: until,
      used_at: until,
    }),
    visitors: {
      insert: ["account_id", "token_hash", "password_hash", "expires_at"],
      update: ["used_at"],
      delete: true,
    },
    retention: { live: "30d" },
    dailyCap: 1000,
    indexes: [
      { columns: ["token_hash"], outside: true },
      { columns: ["account_id"], outside: true },
    ],
  },
  login_throttle: {
    description: "Failed logins per address.",
    columns: {
      email_hash: "hash",
      failures: "int",
      window_started_at: "timestamp",
      expires_at: "timestamp",
    },
    direction: both({
      email_hash: until,
      failures: until,
      window_started_at: until,
      expires_at: until,
    }),
    visitors: {
      insert: ["email_hash", "failures", "window_started_at", "expires_at"],
      update: ["failures", "window_started_at", "expires_at"],
      delete: true,
    },
    retention: { live: "30d" },
    dailyCap: 1000,
    indexes: [{ columns: ["email_hash"], unique: true, outside: true }],
  },
  subscribers: {
    description: "Newsletter subscribers.",
    columns: {
      email: "email",
      email_hash: "hash",
      confirm_token_hash: "hash",
      confirm_expires_at: "timestamp_nullable",
      confirmed_at: "timestamp_nullable",
    },
    direction: both({
      email_hash: "row",
      confirm_token_hash: "row",
      confirm_expires_at: "row",
      confirmed_at: "row",
    }),
    visitors: {
      insert: ["email", "email_hash", "confirm_token_hash", "confirm_expires_at"],
      update: ["confirm_token_hash", "confirm_expires_at", "confirmed_at"],
    },
    retention: { live: "forever" },
    dailyCap: 1000,
    indexes: [
      { columns: ["email_hash"], unique: true, outside: true },
      { columns: ["confirm_token_hash"], outside: true },
    ],
  },
  forms: {
    description: "Form definitions.",
    columns: { title: "string", fields: "jsonb" },
    direction: { publish: { when: "release", columns: ["title", "fields"] } },
  },
  submissions: {
    description: "Form answers.",
    columns: {
      form_id: "uuid",
      email: "email",
      answers: { fields: { table: "forms", key: "id", definition: "fields", rowKey: "form_id" } },
    },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["form_id", "email", "answers"] },
    retention: { live: "30d" },
    dailyCap: 2,
  },
  notices: {
    description: "Notices shown at once.",
    columns: { title: "string", body: "text" },
    direction: { publish: { when: "now", columns: ["title"] } },
  },
  questions: {
    description: "What visitors ask the site assistant.",
    columns: { question: "text", lang: "string" },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["question", "lang"] },
    retention: { live: "30d" },
    dailyCap: 3,
  },
} as const satisfies PluginTables;

/** A block operation; its reads and writes are what the block reaches. */
const block = (
  name: string,
  blockName: Extract<PublicOperationDef["run"], { action: "block" }>["block"],
  input: z.ZodType,
  options?: Record<string, string | number>,
  kind: "read" | "write" = "write",
): PublicOperationDef => {
  const run = { action: "block", block: blockName, ...(options ? { options } : {}) } as const;
  const used = runTablesOf(run, TABLES);
  return {
    name,
    kind,
    captcha: "none",
    input,
    reads: [...used.reads],
    writes: [...used.writes],
    run,
  };
};

const OPS: PublicOperationDef[] = [
  block("signup", "visitor-auth.signup", visitorAuthInputs.credentials),
  block("verify", "visitor-auth.verify-email", visitorAuthInputs.verify),
  block("login", "visitor-auth.login", visitorAuthInputs.credentials),
  block("me", "visitor-auth.me", visitorAuthInputs.session, undefined, "read"),
  block("logout", "visitor-auth.logout", visitorAuthInputs.session),
  block("request_reset", "visitor-auth.request-password-reset", visitorAuthInputs.email),
  block("reset", "visitor-auth.reset-password", visitorAuthInputs.reset),
  block(
    "subscribe",
    "double-opt-in.subscribe",
    z.object({ email: z.string().max(254), hp_address: z.string().optional() }).strict(),
    { table: "subscribers", mail: "confirm_subscription", hours: 48 },
  ),
  block("confirm", "double-opt-in.confirm", z.object({ token: z.string().min(16) }).strict(), {
    table: "subscribers",
  }),
  {
    name: "submit",
    kind: "write",
    captcha: "none",
    input: z
      .object({
        form_id: z.string(),
        email: z.string(),
        answers: z.record(z.string(), z.unknown()),
      })
      .strict(),
    reads: [],
    writes: ["submissions"],
    run: {
      action: "insert",
      table: "submissions",
      values: {
        form_id: { from: "input", field: "form_id" },
        email: { from: "input", field: "email" },
        answers: { from: "input", field: "answers" },
      },
      answer: { sent: true },
    },
  },
  {
    name: "notices",
    kind: "read",
    captcha: "none",
    input: z.object({}).strict(),
    reads: ["notices"],
    writes: [],
    run: { action: "list", table: "notices", limit: 10, columns: ["title"], as: "notices" },
  },
];

const sendMail = (description: string) => ({
  description,
  on: { send: true },
  to: { recipient: true },
  template: { subject: description, text: [description] },
});

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;
let gateway: DatabaseAdapter;
const registry = new OperationRegistry();
let adminInfra: PluginHostInfra;
let pluginId: string;
const events: VisitorWriteEvent[] = [];

/** Run `fn` as the system on `url`, scoped to the plugin's rows. */
async function as<T>(url: string, fn: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(url);
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      if (pluginId) await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await sql.end();
  }
}
const outside = <T>(fn: (tx: SQL) => Promise<T>) =>
  as(process.env.PUBLIC_ADMIN_DATABASE_URL as string, fn);
const admin = <T>(fn: (tx: SQL) => Promise<T>) => as(process.env.ADMIN_DATABASE_URL as string, fn);

/** A visitor call as the gateway makes it. */
async function call(
  operationName: string,
  args: unknown,
  sessionToken: string | null = null,
): Promise<{
  result: Awaited<ReturnType<typeof runPluginOperation>>;
  session: { kind: string; sessionToken?: string };
}> {
  setHostInfra({ adapter: gateway, registry });
  const sessionMutation = { current: { kind: "none" } as { kind: string; sessionToken?: string } };
  try {
    const result = await runPluginOperation({
      invocation: { origin: "visitor", actorId: "visitor" },
      pluginSlug: SLUG,
      operationName,
      args,
      visitorContext: {
        visitorId: null,
        sessionToken,
        captcha: { enforced: false, proofVerified: false },
        sessionMutation: sessionMutation as never,
      },
    });
    return { result, session: sessionMutation.current };
  } finally {
    setHostInfra(adminInfra);
  }
}

function lastMails(): VisitorWriteEvent["blockMails"] {
  return events.at(-1)?.blockMails ?? [];
}

async function collect(table: keyof typeof TABLES): Promise<void> {
  registerCollectOps(registry);
  for (const source of collectSources(adminInfra))
    await drainTable({
      registry,
      adapter,
      source,
      plugin: { pluginId, slug: SLUG },
      table,
      decl: TABLES[table],
    });
}

const LEGACY_PASSWORD = "the old password";
const LEGACY_SESSION = "f".repeat(64);
/** When the format-1 account `old@example.com` signed up. */
const LEGACY_SIGNED_UP = "2025-04-05T06:07:08.000Z";

/**
 * What the format-1 blocks left in the live public database: a verified
 * account with its #1334 key, two pre-#1334 spellings of one address, a
 * session, and a subscriber under the old 64-bit address hash.
 */
async function seedFormatOneState(): Promise<void> {
  const password = await Bun.password.hash(LEGACY_PASSWORD, {
    algorithm: "argon2id",
    memoryCost: 19_456,
    timeCost: 2,
  });
  await as(process.env.PUBLIC_ADMIN_DATABASE_URL as string, async (tx) => {
    await tx.unsafe(`CREATE SCHEMA "${SCHEMA}"`);
    await tx.unsafe(`
      CREATE TABLE "${SCHEMA}".public_users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email text, email_key text, password_hash text, email_verified_at timestamptz, last_login_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE "${SCHEMA}".visitor_sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        public_user_id uuid, token_hash text, expires_at timestamptz);
      CREATE TABLE "${SCHEMA}".subscribers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email text, email_hash text, confirm_token text, confirm_expires_at timestamptz,
        confirmed_at timestamptz, unsub_token text);`);
    const old = crypto.randomUUID();
    await tx`INSERT INTO ${tx(SCHEMA)}.public_users (id, email, email_key, password_hash, email_verified_at, created_at)
             VALUES (${old}::uuid, 'old@example.com', ${await sha256HexOf("old@example.com")}, ${password}, now(),
                     ${LEGACY_SIGNED_UP}),
                    (gen_random_uuid(), 'Dup@Example.com', NULL, ${password}, now(), now()),
                    (gen_random_uuid(), 'dup@example.com', NULL, ${password}, now(), now())`;
    await tx`INSERT INTO ${tx(SCHEMA)}.visitor_sessions (public_user_id, token_hash, expires_at)
             VALUES (${old}::uuid, ${await sha256HexOf(LEGACY_SESSION)}, now() + interval '1 day')`;
    await tx`INSERT INTO ${tx(SCHEMA)}.subscribers (email, email_hash, confirmed_at)
             VALUES ('legacy@example.com', '00ab00ab00ab00ab', now())`;
  });
}

beforeAll(async () => {
  for (const url of [
    process.env.ADMIN_DATABASE_URL,
    process.env.PUBLIC_ADMIN_DATABASE_URL,
    process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL,
  ])
    await as(url as string, (tx) => tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`));
  await seedFormatOneState();
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: process.env.ADMIN_DATABASE_URL as string,
    publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL as string,
  });
  stagingAdapter = new DatabaseAdapter({
    adminDatabaseUrl: null,
    publicDatabaseUrl: process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL as string,
    publicDatabase: "cms_public_staging",
    expectedRoles: { admin: null, public: ["admin_role"] },
  });
  gateway = new DatabaseAdapter({
    adminDatabaseUrl: null,
    publicDatabaseUrl: process.env.PUBLIC_DATABASE_URL as string,
    expectedRoles: { admin: null, public: ["public_role"] },
  });
  adminInfra = { adapter, stagingAdapter, registry };
  const result = await bootstrap({
    infra: adminInfra,
    systemActorId: actorId,
    pluginsRoot: "/unused",
    testPlugins: [
      {
        definition: definePlugin<PluginContextTier1>({
          slug: SLUG,
          tier: 1,
          version: "1.0.0",
          manifestFormat: 2,
          tables: TABLES,
          requestedCapabilities: ["email"],
          requires: ["email"],
          capabilityConstraints: { email: { maxDailySends: 100 } },
          mails: {
            verify_email: sendMail("Confirm your address"),
            signup_existing_account: sendMail("You have an account"),
            password_reset: sendMail("Reset your password"),
            confirm_subscription: sendMail("Confirm your subscription"),
          },
          publicOperations: OPS,
          operations: { probe: async () => true },
        }),
      },
    ],
  });
  expect(result.failed).toEqual([]);
  const loaded = loadedPlugins.bySlug(SLUG);
  if (!loaded) throw new Error("not loaded");
  pluginId = loaded.pluginId;
  // The admin's release of the publish-release tables (what Publish live writes).
  await outside(async (tx) => {
    await tx`INSERT INTO published_projection_sections (section) VALUES (${`plugin:${pluginId}`})
             ON CONFLICT DO NOTHING`;
    const rows = [
      ["auth_config", crypto.randomUUID(), { signup_open: true, password_min_length: 10 }],
      [
        "forms",
        FORM_ID,
        {
          title: "Contact",
          fields: { fields: [{ name: "message", label: "Message", required: true }] },
        },
      ],
    ] as const;
    for (const [table, id, row] of rows)
      await tx`INSERT INTO published_plugin_rows (plugin_id, table_name, row_id, row)
               VALUES (${pluginId}::uuid, ${table}, ${id}::uuid, ${JSON.stringify({ id, ...row })}::text::jsonb)`;
  });
  registerVisitorWriteHook("t1893-capture", async (e) => {
    events.push(e);
  });
});

afterAll(async () => {
  unregisterVisitorWriteHook("t1893-capture");
  resetPluginHost();
  await adapter.close();
  await stagingAdapter.close();
  await gateway.close();
  // The format-1 seed has no row security (the fixture is no emitter's
  // output); left behind, it fails the next migration run's RLS drift check.
  for (const url of [
    process.env.ADMIN_DATABASE_URL,
    process.env.PUBLIC_ADMIN_DATABASE_URL,
    process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL,
  ])
    await as(url as string, (tx) => tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`));
});

const EMAIL = "Kim@Example.com";
const PASSWORD = "correct horse battery";

describe("the core blocks' legacy step (#1893)", () => {
  it("moved the format-1 accounts and sessions, keeping what does not fit", async () => {
    const accounts = (await outside((tx) =>
      tx.unsafe(`SELECT email, email_hash FROM ${SCHEMA}.accounts ORDER BY email`),
    )) as { email: string; email_hash: string }[];
    expect(accounts).toEqual([
      { email: "dup@example.com", email_hash: await sha256HexOf("dup@example.com") },
      { email: "old@example.com", email_hash: await sha256HexOf("old@example.com") },
    ]);
    const left = (await outside((tx) =>
      tx.unsafe(`SELECT count(*)::int AS n FROM ${SCHEMA}.public_users`),
    )) as { n: number }[];
    expect(left[0]?.n).toBe(1);
    const gone = (await outside((tx) =>
      tx.unsafe(
        `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = '${SCHEMA}' AND table_name = 'visitor_sessions'`,
      ),
    )) as { n: number }[];
    expect(gone[0]?.n).toBe(0);
  });

  it("copied the moved accounts into the admin with the time they signed up", async () => {
    const rows = (await admin((tx) =>
      tx.unsafe(`SELECT email, environment, created_at FROM ${SCHEMA}.accounts ORDER BY email`),
    )) as { email: string; environment: string; created_at: Date }[];
    expect(rows.map((r) => [r.email, r.environment])).toEqual([
      ["dup@example.com", "live"],
      ["old@example.com", "live"],
    ]);
    expect(rows[1]?.created_at.toISOString()).toBe(LEGACY_SIGNED_UP);
  });

  it("a moved session and a moved account work with the format-2 blocks", async () => {
    const me = await call("me", {}, LEGACY_SESSION);
    expect(me.result.ok && (me.result.value as { authenticated: boolean }).authenticated).toBe(
      true,
    );
    const login = await call("login", { email: "OLD@example.com", password: LEGACY_PASSWORD });
    expect(login.result.ok).toBe(true);
  });

  it("rehashed the old subscriber, so a repeat sign-up finds it", async () => {
    const rows = (await outside((tx) =>
      tx.unsafe(`SELECT email_hash FROM ${SCHEMA}.subscribers`),
    )) as { email_hash: string }[];
    expect(rows).toEqual([{ email_hash: await sha256HexOf("legacy@example.com") }]);
    await call("subscribe", { email: "Legacy@example.com" });
    expect(lastMails()).toEqual([]);
  });
});

describe("visitor-auth over both tables (#1893)", () => {
  let verifyToken = "";
  let session = "";

  it("signs up: the address and hashes outside, a verification mail named", async () => {
    const { result } = await call("signup", { email: EMAIL, password: PASSWORD });
    expect(result).toEqual({ ok: true, value: { awaitingVerification: true } });
    const mails = lastMails();
    expect(mails.map((m) => [m.mail, m.to])).toEqual([["verify_email", "kim@example.com"]]);
    verifyToken = mails[0]?.token ?? "";
    const rows = (await outside((tx) =>
      tx.unsafe(
        `SELECT email, email_hash, confirmed_at FROM ${SCHEMA}.accounts WHERE email = 'kim@example.com'`,
      ),
    )) as { email: string; email_hash: string; confirmed_at: string | null }[];
    expect(rows).toEqual([
      {
        email: "kim@example.com",
        email_hash: await sha256HexOf("kim@example.com"),
        confirmed_at: null,
      },
    ]);
  });

  it("refuses a login before the address is verified, and counts it", async () => {
    const { result } = await call("login", { email: EMAIL, password: PASSWORD });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("Rejected");
    const throttle = (await outside((tx) =>
      tx.unsafe(`SELECT failures, expires_at > now() AS open FROM ${SCHEMA}.login_throttle`),
    )) as { failures: number; open: boolean }[];
    expect(throttle).toEqual([{ failures: 1, open: true }]);
  });

  it("verifies with the link and the sign-up password, then logs in", async () => {
    const verified = await call("verify", { token: verifyToken, password: PASSWORD });
    expect(verified.result).toEqual({ ok: true, value: { verified: true } });
    const again = await call("verify", { token: verifyToken, password: PASSWORD });
    expect(again.result.ok).toBe(false);
    const login = await call("login", { email: "  kim@EXAMPLE.com ", password: PASSWORD });
    expect(login.result.ok).toBe(true);
    expect(login.session.kind).toBe("set");
    session = login.session.sessionToken ?? "";
    const throttle = (await outside((tx) =>
      tx.unsafe(`SELECT count(*)::int AS n FROM ${SCHEMA}.login_throttle`),
    )) as { n: number }[];
    expect(throttle[0]?.n).toBe(0);
  });

  it("me answers the account id and the confirmed flag, never the address", async () => {
    const { result } = await call("me", {}, session);
    expect(result.ok && (result.value as Record<string, unknown>)).toMatchObject({
      authenticated: true,
      confirmed: true,
    });
    expect(result.ok && "email" in (result.value as object)).toBe(false);
  });

  it("after the collect only checks stay outside; a block by the team ends the session", async () => {
    await collect("accounts");
    const kimHash = await sha256HexOf("kim@example.com");
    const out = (await outside((tx) =>
      tx.unsafe(
        `SELECT id::text, email, blocked FROM ${SCHEMA}.accounts WHERE email_hash = '${kimHash}'`,
      ),
    )) as { id: string; email: string | null; blocked: boolean | null }[];
    expect(out.map((r) => r.email)).toEqual([null]);
    const inAdmin = (await admin((tx) =>
      tx.unsafe(`SELECT email FROM ${SCHEMA}.accounts ORDER BY email`),
    )) as { email: string }[];
    expect(inAdmin.map((r) => r.email)).toEqual([
      "dup@example.com",
      "kim@example.com",
      "old@example.com",
    ]);
    // The team blocks the account in the admin; publish-now brings it out.
    const { makePluginContext } = await import("../capabilities.js");
    const plugin = loadedPlugins.bySlug(SLUG);
    if (!plugin) throw new Error("not loaded");
    const ctx = (await makePluginContext({
      plugin,
      infra: adminInfra,
      invocation: { origin: "owner-panel", actorId },
    })) as PluginContextTier1;
    await ctx.adminQuery?.update("accounts", out[0]?.id as string, { blocked: true });
    const me = await call("me", {}, session);
    expect(me.result).toEqual({ ok: true, value: { authenticated: false } });
    const login = await call("login", { email: EMAIL, password: PASSWORD });
    expect(login.result.ok).toBe(false);
  });

  it("signs up a known address with one answer and the existing-account mail", async () => {
    await outside((tx) => tx.unsafe(`UPDATE ${SCHEMA}.accounts SET blocked = NULL`));
    const { result } = await call("signup", { email: EMAIL, password: "another password!" });
    expect(result).toEqual({ ok: true, value: { awaitingVerification: true } });
    expect(lastMails().map((m) => m.mail)).toEqual(["signup_existing_account"]);
  });

  it("resets the password with the mailed link and ends every session", async () => {
    const unknown = await call("request_reset", { email: "nobody@example.com" });
    expect(unknown.result).toEqual({ ok: true, value: { issued: true } });
    expect(lastMails()).toEqual([]);
    await call("request_reset", { email: EMAIL });
    const token = lastMails()[0]?.token ?? "";
    expect(lastMails()[0]?.mail).toBe("password_reset");
    const reset = await call("reset", { token, newPassword: "a brand new secret" });
    expect(reset.result).toEqual({ ok: true, value: { reset: true } });
    const me = await call("me", {}, session);
    expect(me.result).toEqual({ ok: true, value: { authenticated: false } });
    const login = await call("login", { email: EMAIL, password: "a brand new secret" });
    expect(login.result.ok).toBe(true);
  });
});

describe("double opt-in over a both table (#1893)", () => {
  it("subscribes once per address, confirms by the mailed token, and keeps one answer", async () => {
    const first = await call("subscribe", { email: "Ann@Example.com" });
    expect(first.result).toEqual({ ok: true, value: { awaitingConfirm: true } });
    const firstToken = lastMails()[0]?.token ?? "";
    await call("subscribe", { email: "ann@example.com" });
    const secondToken = lastMails()[0]?.token ?? "";
    expect(secondToken).not.toBe(firstToken);
    const stale = await call("confirm", { token: firstToken });
    expect(stale.result.ok).toBe(false);
    const ok = await call("confirm", { token: secondToken });
    expect(ok.result).toEqual({ ok: true, value: { confirmed: true } });
    const annHash = await sha256HexOf("ann@example.com");
    const rows = (await outside((tx) =>
      tx.unsafe(
        `SELECT confirmed_at IS NOT NULL AS confirmed FROM ${SCHEMA}.subscribers WHERE email_hash = '${annHash}'`,
      ),
    )) as { confirmed: boolean }[];
    expect(rows).toEqual([{ confirmed: true }]);
    await call("subscribe", { email: "ann@example.com" });
    expect(lastMails()).toEqual([]);
  });

  it("answers a filled honeypot like a sign-up and stores nothing", async () => {
    const r = await call("subscribe", { email: "bot@example.com", hp_address: "x" });
    expect(r.result).toEqual({ ok: true, value: { awaitingConfirm: true } });
    const n = (await outside((tx) =>
      tx.unsafe(`SELECT count(*)::int AS n FROM ${SCHEMA}.subscribers`),
    )) as { n: number }[];
    expect(n[0]?.n).toBe(2);
  });
});

describe("runs over tables (#1893)", () => {
  it("checks answers against the released form, values against their kinds, then the door", async () => {
    const missing = await call("submit", { form_id: FORM_ID, email: "a@example.com", answers: {} });
    expect(missing.result.ok).toBe(false);
    if (!missing.result.ok) expect(missing.result.error.kind).toBe("Rejected");
    const extra = await call("submit", {
      form_id: FORM_ID,
      email: "a@example.com",
      answers: { message: "hi", other: "x" },
    });
    expect(!extra.result.ok && extra.result.error.kind).toBe("Rejected");
    const unknownForm = await call("submit", {
      form_id: crypto.randomUUID(),
      email: "a@example.com",
      answers: { message: "hi" },
    });
    expect(!unknownForm.result.ok && unknownForm.result.error.kind).toBe("Rejected");
    const badEmail = await call("submit", {
      form_id: FORM_ID,
      email: "Not An Address",
      answers: { message: "hi" },
    });
    expect(!badEmail.result.ok && badEmail.result.error.kind).toBe("Rejected");
    const ok = { form_id: FORM_ID, email: "a@example.com", answers: { message: "hi" } };
    expect((await call("submit", ok)).result).toEqual({ ok: true, value: { sent: true } });
    expect((await call("submit", ok)).result.ok).toBe(true);
    const third = await call("submit", ok);
    expect(!third.result.ok && third.result.error.kind).toBe("TooManyToday");
    expect(events.at(-1)?.inserted?.table).toBe("submissions");
  });

  it("lists a publish-now table from its outside twin, only the published columns", async () => {
    const { makePluginContext } = await import("../capabilities.js");
    const plugin = loadedPlugins.bySlug(SLUG);
    if (!plugin) throw new Error("not loaded");
    const ctx = (await makePluginContext({
      plugin,
      infra: adminInfra,
      invocation: { origin: "owner-panel", actorId },
    })) as PluginContextTier1;
    await ctx.adminQuery?.insert("notices", { title: "Open Sunday", body: "internal" });
    const { result } = await call("notices", {});
    expect(result).toEqual({ ok: true, value: { notices: [{ title: "Open Sunday" }] } });
  });
});

describe("site-assistant questions (#1893)", () => {
  const op = aiChatOperationManifest.parse({
    name: "ask",
    kind: "ai-chat",
    description: "Answers visitors.",
    prompt: { fields: ["assistant.persona"] },
    tools: [{ plugin: "site-search", operation: "search" }],
    questions: {
      table: "questions",
      onlyIf: { config: "assistant.keep_questions", equals: true },
      drop: { patterns: ["email", "phone"] },
    },
  });
  /** As the gateway asks: on its public_role host. */
  const ask = async (question: string, asked = op) => {
    setHostInfra({ adapter: gateway, registry });
    try {
      return await recordVisitorQuestion({ slug: SLUG, op: asked, question, lang: "de" });
    } finally {
      setHostInfra(adminInfra);
    }
  };
  const kept = async () =>
    (await outside((tx) =>
      tx.unsafe(`SELECT question, lang FROM ${SCHEMA}.questions ORDER BY created_at`),
    )) as { question: string; lang: string }[];

  it("keeps a question only while the Owner's released switch is on", async () => {
    let keep = false;
    setPublishedVisitorConfigReader(async () => ({ "assistant.keep_questions": keep }));
    try {
      expect(await ask("Wann habt ihr offen?")).toBe("done");
      expect(await kept()).toEqual([]);
      keep = true;
      expect(await ask("Wann habt ihr offen?")).toBe("done");
      expect(await kept()).toEqual([{ question: "Wann habt ihr offen?", lang: "de" }]);
      // A question that looks like personal data stores nothing.
      expect(await ask("Ruft mich an: +49 170 1234567")).toBe("done");
      expect(await ask("schreibt an kim@example.com")).toBe("done");
      expect((await kept()).length).toBe(1);
      expect(await ask("Zweite Frage")).toBe("done");
      expect(await ask("Dritte Frage")).toBe("done");
      expect(await ask("Vierte Frage")).toBe("too-many-today");
      expect((await kept()).length).toBe(3);
    } finally {
      setPublishedVisitorConfigReader(null);
    }
  });

  it("does nothing for a conversation that keeps no questions", async () => {
    const { questions: _none, ...plain } = op;
    expect(await ask("x", plain)).toBe("not-kept");
  });
});
