// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — every shipped plugin whose visitors wrote a format-1 inbox
 * or visitor-state table keeps that history through the update to
 * manifest format 2 (the loader's legacy step, plugin-host
 * `tables/legacy-history.ts`), on real Postgres, through the real loader.
 *
 * The format-2 plugins load once; then each such table is put back the
 * way a format-1 install held it, by SQL (`fixtures/format-one-table.ts`:
 * the old table shapes as the format-1 manifests declared them, row
 * security on the plugin, rows in the live and the staging database, no
 * admin twin). The next load is the update. Per plugin, what survives:
 * the row's time (`created_at`, or format 1's `submitted_at` where the
 * table had no `created_at`), the columns only the team wrote (forms'
 * status, comments' status, `submitted_at` and `parent_id`), and the
 * environment of the database the row came from. Without the legacy
 * step's copy the collect would date every old row to the update and the
 * outside DDL would drop the team's columns before it. auth's accounts
 * had another table name in format 1 (`public_users`); the core block's
 * legacy step moves them and copies them into the admin the same way.
 *
 * consent-manager also checks the list conversion: format 1 kept
 * `granted` as jsonb, the gateway binds the declared `text[]`; after the
 * update a visitor's decision is stored in both public databases.
 */

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import authPlugin from "@caelo-cms/plugin-auth";
import commentsPlugin from "@caelo-cms/plugin-comments";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import formsPlugin from "@caelo-cms/plugin-forms";
import {
  bootstrap,
  collectSources,
  drainTable,
  loadedPlugins,
  resetPluginHost,
} from "@caelo-cms/plugin-host";
import newsletterPlugin from "@caelo-cms/plugin-newsletter";
import ratingsPlugin from "@caelo-cms/plugin-ratings";
import { type PluginTableDecl, sha256HexOf } from "@caelo-cms/plugin-sdk";
import siteAssistantPlugin from "@caelo-cms/plugin-site-assistant";
import siteSearchPlugin from "@caelo-cms/plugin-site-search";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";
import { rewindToFormatOne } from "./fixtures/format-one-table.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL as string;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL as string;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL as string;
const GATEWAY_URL = process.env.PUBLIC_DATABASE_URL as string;
const STAGING_GATEWAY_URL = process.env.PUBLIC_STAGING_DATABASE_URL as string;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL || !GATEWAY_URL || !STAGING_GATEWAY_URL)
  throw new Error("DB URLs required");

setDefaultTimeout(120_000);

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
// Dependencies first: ratings needs consent-manager, site-assistant needs site-search.
const PLUGINS = [
  formsPlugin,
  commentsPlugin,
  consentPlugin,
  ratingsPlugin,
  siteSearchPlugin,
  siteAssistantPlugin,
  newsletterPlugin,
  authPlugin,
] as const;
const SLUGS = PLUGINS.map((p) => p.slug);
const PAGE = "6b1f0c3a-8b2e-4c7d-9a61-189300000100";

/** Old row ids, one letter per plugin. */
const id = (n: number) => `6b1f0c3a-8b2e-4c7d-9a61-1893000000${String(n).padStart(2, "0")}`;
const F = { read: id(1), fresh: id(2), staged: id(3) };
const C = { approved: id(11), reply: id(12), staged: id(13) };
const K = { old: id(21), broken: id(22), staged: id(23) };
const R = { vote: id(31), notAPage: id(32), staged: id(33) };
const S = { search: id(41), staged: id(42) };
const A = { feedback: id(51), staged: id(52) };
const N = { mixed: id(61), staged: id(62) };
const U = { old: id(71), staged: id(72) };
/** A format-1 password hash (argon2id PHC); the copy checks its shape only. */
const PASSWORD_HASH = "$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA";

let adapter: DatabaseAdapter;
let staging: DatabaseAdapter;
let registry: OperationRegistry;
const pluginIds = new Map<string, string>();

async function onDb<T>(url: string, fn: (tx: SQL) => Promise<T>, slug?: string): Promise<T> {
  const conn = new SQL(url);
  try {
    return (await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const pluginId = slug ? pluginIds.get(slug) : undefined;
      if (pluginId) await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await conn.end();
  }
}

/** The admin twin's rows of `slug`'s `table`, with their time as ISO text. */
async function adminRows(
  slug: string,
  table: string,
  columns: string,
): Promise<Record<string, unknown>[]> {
  const schema = `plugin_${slug.replaceAll("-", "_")}`;
  return onDb(
    ADMIN_URL,
    (tx) =>
      tx.unsafe(
        `SELECT id::text AS id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
                environment, ${columns} FROM "${schema}"."${table}" ORDER BY id`,
      ),
    slug,
  );
}

async function outsideCount(url: string, slug: string, table: string): Promise<number> {
  const schema = `plugin_${slug.replaceAll("-", "_")}`;
  const rows = (await onDb(
    url,
    (tx) => tx.unsafe(`SELECT count(*)::int AS n FROM "${schema}"."${table}"`),
    slug,
  )) as { n: number }[];
  return rows[0]?.n ?? -1;
}

async function wipe(): Promise<void> {
  resetPluginHost();
  await onDb(ADMIN_URL, async (tx) => {
    const plugins = `SELECT id FROM plugins WHERE slug IN (${SLUGS.map((s) => `'${s}'`).join(", ")})`;
    const owned = `SELECT id FROM actors WHERE plugin_id IN (${plugins})`;
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (${owned})`);
    await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (${owned})`);
    await tx.unsafe(`DELETE FROM actors WHERE plugin_id IN (${plugins})`);
    // The plugins' list types outlive their plugin rows (plugin_id SET NULL).
    const types = `SELECT id FROM list_types WHERE ${SLUGS.map((s) => `slug LIKE '${s}-%'`).join(" OR ")}`;
    await tx.unsafe(`DELETE FROM lists WHERE list_type_id IN (${types})`);
    await tx.unsafe(`DELETE FROM list_types WHERE id IN (${types})`);
    await tx.unsafe(`DELETE FROM plugins WHERE id IN (${plugins})`);
  });
  for (const url of [ADMIN_URL, PUBLIC_URL, STAGING_URL])
    await onDb(url, async (tx) => {
      for (const slug of SLUGS) {
        const schema = `plugin_${slug.replaceAll("-", "_")}`;
        await tx.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${schema}`;
      }
    });
}

async function load(): Promise<void> {
  resetPluginHost();
  const report = await bootstrap({
    infra: { adapter, registry, stagingAdapter: staging },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: PLUGINS.map((definition) => ({ definition: definition as never })),
  });
  expect(report.failed).toEqual([]);
  for (const slug of SLUGS) {
    const loaded = loadedPlugins.bySlug(slug);
    if (!loaded) throw new Error(`${slug} did not load`);
    pluginIds.set(slug, loaded.pluginId);
  }
}

/** What each plugin's format-1 install held, table by table. */
async function seedFormatOne(): Promise<void> {
  const rewind = (
    slug: string,
    table: string,
    columns: string,
    rows: Parameters<typeof rewindToFormatOne>[0]["rows"],
  ) => rewindToFormatOne({ slug, pluginId: pluginIds.get(slug) as string, table, columns, rows });
  await rewind(
    "forms",
    "form_submissions",
    `form_slug text, page_id text, data jsonb,
     status text CHECK (status IN ('new', 'read', 'archived', 'spam')),
     submitted_at timestamptz NOT NULL DEFAULT now()`,
    {
      live: [
        {
          id: F.read,
          form_slug: "contact",
          page_id: PAGE,
          data: { message: "Read in October." },
          status: "read",
          submitted_at: "2026-10-01T12:00:00Z",
        },
        {
          id: F.fresh,
          form_slug: "contact",
          page_id: PAGE,
          data: { message: "Not read yet." },
          status: "new",
          submitted_at: "2026-09-15T08:00:00Z",
        },
      ],
      staging: [
        {
          id: F.staged,
          form_slug: "contact",
          page_id: PAGE,
          data: { message: "A test." },
          status: "spam",
          submitted_at: "2026-11-28T10:00:00Z",
        },
      ],
    },
  );
  await rewind(
    "comments",
    "comments",
    `page_id text, parent_id text, author_name text, content text,
     status text CHECK (status IN ('pending', 'approved', 'rejected', 'spam')),
     submitted_at timestamptz NOT NULL DEFAULT now()`,
    {
      live: [
        {
          id: C.approved,
          page_id: PAGE,
          parent_id: "",
          author_name: "Ada",
          content: "Approved in 1.x.",
          status: "approved",
          submitted_at: "2025-03-01T10:00:00Z",
        },
        {
          id: C.reply,
          page_id: PAGE,
          parent_id: C.approved,
          author_name: "Ben",
          content: "A reply, waiting.",
          status: "pending",
          submitted_at: "2025-03-02T11:00:00Z",
        },
      ],
      staging: [
        {
          id: C.staged,
          page_id: PAGE,
          parent_id: "",
          author_name: "Stan",
          content: "A staging test.",
          status: "pending",
          submitted_at: "2025-03-03T12:00:00Z",
        },
      ],
    },
  );
  await rewind(
    "consent-manager",
    "consent_log",
    `consent_id uuid, granted jsonb, policy_version integer,
     created_at timestamptz NOT NULL DEFAULT now()`,
    {
      live: [
        {
          id: K.old,
          consent_id: id(24),
          granted: ["necessary", "analytics"],
          policy_version: 3,
          created_at: "2026-05-17T09:30:00Z",
        },
        // Not a list: the public side is untrusted, the row is no evidence.
        {
          id: K.broken,
          consent_id: id(25),
          granted: { necessary: true },
          policy_version: 3,
          created_at: "2026-05-18T09:30:00Z",
        },
      ],
      staging: [
        {
          id: K.staged,
          consent_id: id(26),
          granted: ["necessary"],
          policy_version: 3,
          created_at: "2026-11-30T10:00:00Z",
        },
      ],
    },
  );
  await rewind(
    "ratings",
    "ratings",
    `page_id text, visitor_id text, score integer, created_at timestamptz NOT NULL DEFAULT now()`,
    {
      live: [
        {
          id: R.vote,
          page_id: PAGE,
          visitor_id: "v-1",
          score: 4,
          created_at: "2026-09-01T00:00:00Z",
        },
        // Format 1 took any page key; format 2's page is a page id.
        {
          id: R.notAPage,
          page_id: "home",
          visitor_id: "v-2",
          score: 5,
          created_at: "2026-09-02T00:00:00Z",
        },
      ],
      staging: [
        {
          id: R.staged,
          page_id: PAGE,
          visitor_id: "v-3",
          score: 1,
          created_at: "2026-11-29T00:00:00Z",
        },
      ],
    },
  );
  await rewind(
    "site-search",
    "search_events",
    `kind text CHECK (kind IN ('search', 'click')), text text, lang text, day text,
     results integer, target text, previous text, created_at timestamptz NOT NULL DEFAULT now()`,
    {
      live: [
        {
          id: S.search,
          kind: "search",
          text: "Preise",
          lang: "de",
          day: "2026-11-25",
          results: 3,
          target: "",
          previous: "",
          created_at: "2026-11-25T10:00:00Z",
        },
      ],
      staging: [
        {
          id: S.staged,
          kind: "search",
          text: "Testsuche",
          lang: "de",
          day: "2026-11-26",
          results: 0,
          target: "",
          previous: "",
          created_at: "2026-11-26T10:00:00Z",
        },
      ],
    },
  );
  await rewind(
    "site-assistant",
    "feedback",
    `kind text CHECK (kind IN ('helpful', 'not_helpful', 'unanswered')), question text,
     note text, lang text, day text, created_at timestamptz NOT NULL DEFAULT now()`,
    {
      live: [
        {
          id: A.feedback,
          kind: "not_helpful",
          question: "Was kostet das?",
          note: "Keine Preise gefunden.",
          lang: "de",
          day: "2026-11-20",
          created_at: "2026-11-20T09:00:00Z",
        },
      ],
      staging: [
        {
          id: A.staged,
          kind: "helpful",
          question: "Test?",
          note: "",
          lang: "de",
          day: "2026-11-21",
          created_at: "2026-11-21T09:00:00Z",
        },
      ],
    },
  );
  await rewind(
    "newsletter",
    "subscribers",
    `email text, email_hash text, confirm_token text, confirm_expires_at timestamptz,
     confirmed_at timestamptz, unsub_token text, unsubscribed_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT now()`,
    {
      // Format 1 stored the address as typed (trimmed) and a 64-bit hash.
      live: [
        {
          id: N.mixed,
          email: "Mixed@Example.com",
          email_hash: "00ab00ab00ab00ab",
          confirm_token: "c-mixed",
          confirmed_at: "2026-06-02T00:00:00Z",
          unsub_token: "u-mixed",
          created_at: "2026-06-01T00:00:00Z",
        },
      ],
      staging: [
        {
          id: N.staged,
          email: "stage@example.com",
          email_hash: "00cd00cd00cd00cd",
          confirm_token: "c-stage",
          unsub_token: "u-stage",
          created_at: "2026-11-29T00:00:00Z",
        },
      ],
    },
  );
  // Format 1's accounts table had another name; the core block's legacy step moves it.
  await rewind(
    "auth",
    "public_users",
    `email text, email_key text, password_hash text, email_verified_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT now(), last_login_at timestamptz`,
    {
      live: [
        {
          id: U.old,
          email: "Old@Example.com",
          email_key: null,
          password_hash: PASSWORD_HASH,
          email_verified_at: "2025-04-06T00:00:00Z",
          created_at: "2025-04-05T06:07:08Z",
        },
      ],
      staging: [
        {
          id: U.staged,
          email: "test@example.com",
          email_key: null,
          password_hash: PASSWORD_HASH,
          email_verified_at: null,
          created_at: "2026-11-27T00:00:00Z",
        },
      ],
    },
  );
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  staging = stagingPublicAdapter(STAGING_URL);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipe();
  await load();
  await seedFormatOne();
  // The update.
  await load();
});

afterAll(async () => {
  await wipe();
  await adapter.close();
  await staging.close();
});

describe("format-1 history survives the update to format 2 (#1893 legacy step)", () => {
  it("forms: each submission keeps its date and read status, the staging one is test data", async () => {
    expect(await adminRows("forms", "form_submissions", "status, data")).toEqual([
      {
        id: F.read,
        created_at: "2026-10-01T12:00:00Z",
        environment: "live",
        status: "read",
        data: { message: "Read in October." },
      },
      // Format 2 reads an empty status as new.
      {
        id: F.fresh,
        created_at: "2026-09-15T08:00:00Z",
        environment: "live",
        status: null,
        data: { message: "Not read yet." },
      },
      {
        id: F.staged,
        created_at: "2026-11-28T10:00:00Z",
        environment: "staging",
        status: "spam",
        data: { message: "A test." },
      },
    ]);
    for (const url of [PUBLIC_URL, STAGING_URL])
      expect(await outsideCount(url, "forms", "form_submissions")).toBe(0);
  });

  it("comments: each comment keeps its time, status and parent", async () => {
    expect(
      await adminRows(
        "comments",
        "comments",
        `author_name, status, parent_id::text AS parent_id,
         to_char(submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS submitted_at`,
      ),
    ).toEqual([
      {
        id: C.approved,
        created_at: "2025-03-01T10:00:00Z",
        environment: "live",
        author_name: "Ada",
        status: "approved",
        parent_id: null,
        submitted_at: "2025-03-01T10:00:00Z",
      },
      // Format 2 reads an empty status as waiting.
      {
        id: C.reply,
        created_at: "2025-03-02T11:00:00Z",
        environment: "live",
        author_name: "Ben",
        status: null,
        parent_id: C.approved,
        submitted_at: "2025-03-02T11:00:00Z",
      },
      {
        id: C.staged,
        created_at: "2025-03-03T12:00:00Z",
        environment: "staging",
        author_name: "Stan",
        status: null,
        parent_id: null,
        submitted_at: "2025-03-03T12:00:00Z",
      },
    ]);
    for (const url of [PUBLIC_URL, STAGING_URL])
      expect(await outsideCount(url, "comments", "comments")).toBe(0);
  });

  it("consent-manager: a decision keeps the time it was given (GDPR Art. 7(1)), a row that is no list is dropped", async () => {
    expect(
      await adminRows(
        "consent-manager",
        "consent_log",
        "consent_id::text AS consent_id, granted, policy_version",
      ),
    ).toEqual([
      {
        id: K.old,
        created_at: "2026-05-17T09:30:00Z",
        environment: "live",
        consent_id: id(24),
        granted: ["necessary", "analytics"],
        policy_version: 3,
      },
      {
        id: K.staged,
        created_at: "2026-11-30T10:00:00Z",
        environment: "staging",
        consent_id: id(26),
        granted: ["necessary"],
        policy_version: 3,
      },
    ]);
    for (const url of [PUBLIC_URL, STAGING_URL])
      expect(await outsideCount(url, "consent-manager", "consent_log")).toBe(0);
  });

  it("consent-manager: after the update a visitor's decision is stored, granted as the declared list", async () => {
    const pluginId = pluginIds.get("consent-manager") as string;
    for (const url of [GATEWAY_URL, STAGING_GATEWAY_URL]) {
      const conn = new SQL(url);
      try {
        // The gateway binds the declared list as text[] (storage-columns.ts).
        await conn.begin(async (tx) => {
          await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
          await tx`INSERT INTO plugin_consent_manager.consent_log (consent_id, granted, policy_version)
                   VALUES (${id(27)}::uuid, ARRAY['necessary', 'functional']::text[], 3)`;
        });
      } finally {
        await conn.end();
      }
    }
    const type = (await onDb(
      PUBLIC_URL,
      (tx) => tx`SELECT data_type FROM information_schema.columns
                 WHERE table_schema = 'plugin_consent_manager' AND table_name = 'consent_log'
                   AND column_name = 'granted'`,
    )) as { data_type: string }[];
    expect(type).toEqual([{ data_type: "ARRAY" }]);
  });

  it("ratings: a vote keeps its time; one whose page is no page id is dropped", async () => {
    expect(
      await adminRows("ratings", "ratings", "page_id::text AS page_id, visitor_id, score"),
    ).toEqual([
      {
        id: R.vote,
        created_at: "2026-09-01T00:00:00Z",
        environment: "live",
        page_id: PAGE,
        visitor_id: "v-1",
        score: 4,
      },
      {
        id: R.staged,
        created_at: "2026-11-29T00:00:00Z",
        environment: "staging",
        page_id: PAGE,
        visitor_id: "v-3",
        score: 1,
      },
    ]);
    for (const url of [PUBLIC_URL, STAGING_URL])
      expect(await outsideCount(url, "ratings", "ratings")).toBe(0);
  });

  it("site-search: a counted search keeps its time", async () => {
    expect(await adminRows("site-search", "search_events", "text, results")).toEqual([
      {
        id: S.search,
        created_at: "2026-11-25T10:00:00Z",
        environment: "live",
        text: "Preise",
        results: 3,
      },
      {
        id: S.staged,
        created_at: "2026-11-26T10:00:00Z",
        environment: "staging",
        text: "Testsuche",
        results: 0,
      },
    ]);
  });

  it("site-assistant: a visitor's rating of an answer keeps its time", async () => {
    expect(await adminRows("site-assistant", "feedback", "kind, question")).toEqual([
      {
        id: A.feedback,
        created_at: "2026-11-20T09:00:00Z",
        environment: "live",
        kind: "not_helpful",
        question: "Was kostet das?",
      },
      {
        id: A.staged,
        created_at: "2026-11-21T09:00:00Z",
        environment: "staging",
        kind: "helpful",
        question: "Test?",
      },
    ]);
  });

  it("newsletter: a subscriber keeps the sign-up time and the address, normalised; the gateway keeps the checks", async () => {
    const hash = await sha256HexOf("mixed@example.com");
    expect(
      await adminRows(
        "newsletter",
        "subscribers",
        `email, email_hash, to_char(confirmed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS confirmed`,
      ),
    ).toEqual([
      {
        id: N.mixed,
        created_at: "2026-06-01T00:00:00Z",
        environment: "live",
        email: "mixed@example.com",
        email_hash: hash,
        confirmed: "2026-06-02",
      },
      {
        id: N.staged,
        created_at: "2026-11-29T00:00:00Z",
        environment: "staging",
        email: "stage@example.com",
        email_hash: await sha256HexOf("stage@example.com"),
        confirmed: null,
      },
    ]);
    // The row stays outside for the gateway's lookups until the collect.
    const outside = (await onDb(
      PUBLIC_URL,
      (tx) => tx`SELECT email_hash, caelo_pending FROM plugin_newsletter.subscribers`,
      "newsletter",
    )) as { email_hash: string; caelo_pending: boolean }[];
    expect(outside).toEqual([{ email_hash: hash, caelo_pending: true }]);
    // The collect then clears the address outside and keeps the copied time.
    const pluginId = pluginIds.get("newsletter") as string;
    for (const source of collectSources({ adapter, stagingAdapter: staging }))
      await drainTable({
        registry,
        adapter,
        source,
        plugin: { pluginId, slug: "newsletter" },
        table: "subscribers",
        decl: newsletterPlugin.tables?.subscribers as PluginTableDecl,
      });
    expect(
      (await adminRows("newsletter", "subscribers", "email")).map((r) => [r.email, r.created_at]),
    ).toEqual([
      ["mixed@example.com", "2026-06-01T00:00:00Z"],
      ["stage@example.com", "2026-11-29T00:00:00Z"],
    ]);
    const cleared = (await onDb(
      PUBLIC_URL,
      (tx) => tx`SELECT email, email_hash, caelo_pending FROM plugin_newsletter.subscribers`,
      "newsletter",
    )) as { email: string | null; email_hash: string; caelo_pending: boolean }[];
    expect(cleared).toEqual([{ email: null, email_hash: hash, caelo_pending: false }]);
  });
  it("auth: an account keeps when it signed up (the Accounts panel's date) and its normalised address", async () => {
    expect(
      await adminRows(
        "auth",
        "accounts",
        `email, email_hash, to_char(confirmed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS confirmed`,
      ),
    ).toEqual([
      {
        id: U.old,
        created_at: "2025-04-05T06:07:08Z",
        environment: "live",
        email: "old@example.com",
        email_hash: await sha256HexOf("old@example.com"),
        confirmed: "2025-04-06",
      },
      {
        id: U.staged,
        created_at: "2026-11-27T00:00:00Z",
        environment: "staging",
        email: "test@example.com",
        email_hash: await sha256HexOf("test@example.com"),
        confirmed: null,
      },
    ]);
    // The old table is gone; the account waits outside for the gateway's login.
    for (const url of [PUBLIC_URL, STAGING_URL]) {
      const tables = (await onDb(
        url,
        (tx) => tx`SELECT table_name FROM information_schema.tables
                   WHERE table_schema = 'plugin_auth' AND table_name = 'public_users'`,
      )) as unknown[];
      expect(tables).toEqual([]);
      expect(await outsideCount(url, "auth", "accounts")).toBe(1);
    }
  });
});
