// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the shipped auth plugin on manifest format 2, end to end on
 * real Postgres, with the real loader, the real gateway and a fake mail
 * transport:
 *
 * - An install that held format-1 data updates: accounts keep working
 *   (an old account logs in with its old password), the released sign-up
 *   settings and the pending proposal move into the admin.
 * - Sign-up mails a signed verification link; the link verifies; login,
 *   `me` and logout work over the session cookie; a password reset mails
 *   a link that sets the new password; the released minimum length holds.
 * - The Owner's Accounts panel collects the accounts (the address lives
 *   in the admin only), blocks one (its login is refused at once), unblocks
 *   it and deletes it.
 */

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import auth from "@caelo-cms/plugin-auth";
import { definePlugin, type PluginContextTier1, sha256HexOf } from "@caelo-cms/plugin-sdk";
import {
  type CookieJar,
  dropShippedPlugin,
  prepareShippedPluginSite,
  type SentMail,
  type ShippedPluginSite,
  SITE,
} from "../e2e/shipped-plugin-site.js";

const URLS = {
  admin: process.env.ADMIN_DATABASE_URL ?? "",
  publicAdmin: process.env.PUBLIC_ADMIN_DATABASE_URL ?? "",
  publicGateway: process.env.PUBLIC_DATABASE_URL ?? "",
  stagingAdmin: process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL ?? "",
};
if (Object.values(URLS).some((u) => u === ""))
  throw new Error("ADMIN, PUBLIC_ADMIN, PUBLIC and PUBLIC_STAGING_ADMIN database URLs required");

setDefaultTimeout(120_000);

/** The auth tables as manifest format 1 declared them: what an install holds before the update. */
const FORMAT_ONE = definePlugin<PluginContextTier1>({
  slug: "auth",
  version: "1.4.0",
  tier: 1,
  schema: {
    public_users: {
      id: "uuid",
      email: "string",
      email_key: "string",
      password_hash: "string",
      email_verified_at: "timestamp_nullable",
      created_at: "timestamp",
      last_login_at: "timestamp_nullable",
    },
    visitor_sessions: {
      id: "uuid",
      public_user_id: "string",
      token_hash: "string",
      expires_at: "timestamp",
      created_at: "timestamp",
    },
    password_reset_tokens: {
      id: "uuid",
      public_user_id: "string",
      token_hash: "string",
      expires_at: "timestamp",
      used_at: "timestamp_nullable",
      created_at: "timestamp",
    },
    email_verification_tokens: {
      id: "uuid",
      public_user_id: "string",
      token_hash: "string",
      password_hash: "string",
      expires_at: "timestamp",
      used_at: "timestamp_nullable",
      created_at: "timestamp",
    },
    login_throttle: {
      id: "uuid",
      email_hash: "string",
      failures: "int",
      window_started_at: "timestamp",
      created_at: "timestamp",
    },
    auth_config: {
      id: "uuid",
      signup_open: "bool",
      password_min_length: "int",
      updated_at: "timestamp",
    },
    auth_config_proposals: {
      id: "uuid",
      proposed_signup_open: "bool",
      proposed_password_min_length: "int",
      proposed_by: "string",
      status: "enum:pending,applied,rejected",
      decided_at: "timestamp_nullable",
      reason: "text",
      created_at: "timestamp",
    },
  },
  indexes: {
    schema: {
      public_users: [
        { columns: ["email"], method: "hash" },
        { columns: ["email_key"], unique: true },
      ],
      visitor_sessions: [["token_hash"], ["public_user_id"], ["expires_at"]],
      password_reset_tokens: [["token_hash"], ["expires_at"]],
      email_verification_tokens: [["token_hash"], ["public_user_id"], ["expires_at"]],
      login_throttle: [{ columns: ["email_hash"], unique: true }, ["window_started_at"]],
      auth_config_proposals: [["status", "created_at"]],
    },
  },
  tableKinds: {
    public_users: "visitor-state",
    visitor_sessions: "visitor-state",
    password_reset_tokens: "visitor-state",
    email_verification_tokens: "visitor-state",
    login_throttle: "visitor-state",
    auth_config: "published",
    auth_config_proposals: "private",
  },
  operations: {},
});

const OLD = { id: crypto.randomUUID(), email: "old@example.com", password: "the old password" };
const PROPOSAL = crypto.randomUUID();
const KIM = { email: "kim@example.com", password: "correct horse battery" };

let site: ShippedPluginSite;
let pointersBefore: Record<string, string> = {};

/** The format-1 state: a verified account, the released settings, a pending proposal. */
async function seedFormatOne(): Promise<void> {
  const hash = await Bun.password.hash(OLD.password, {
    algorithm: "argon2id",
    memoryCost: 19_456,
    timeCost: 2,
  });
  const key = await sha256HexOf(OLD.email);
  await site.onPublic(async (tx) => {
    await tx`INSERT INTO plugin_auth.public_users (id, email, email_key, password_hash, email_verified_at)
             VALUES (${OLD.id}::uuid, ${OLD.email}, ${key}, ${hash}, now())`;
    // Format 1 kept the account reference as text.
    await tx`INSERT INTO plugin_auth.visitor_sessions (public_user_id, token_hash, expires_at)
             VALUES (${OLD.id}, ${await sha256HexOf("a legacy session")}, now() + interval '1 day')`;
    await tx`INSERT INTO plugin_auth.auth_config (signup_open, password_min_length, updated_at)
             VALUES (true, 10, now())`;
    await tx`INSERT INTO plugin_auth.auth_config_proposals
               (id, proposed_signup_open, proposed_password_min_length, proposed_by, status, reason)
             VALUES (${PROPOSAL}::uuid, false, 12, 'ai', 'pending', '')`;
  });
}

/** The token of the link to `operation` in the last mail to `to`. */
function tokenOf(mails: readonly SentMail[], to: string, operation: string): string {
  const mail = mails.filter((m) => m.to === to).at(-1);
  const link = new RegExp(`${SITE}/api/_caelo/mail-link/auth/${operation}\\?token=[^"\\s<>]+`).exec(
    mail?.text ?? "",
  )?.[0];
  if (!link) throw new Error(`no ${operation} link in the mail to ${to}`);
  return new URL(link).searchParams.get("token") ?? "";
}

async function account(email: string): Promise<{ id: string; status: string } | undefined> {
  const r = (await site.run("list_accounts", {})) as {
    accounts: { id: string; email: string; status: string }[];
  };
  return r.accounts.find((a) => a.email === email);
}

beforeAll(async () => {
  await dropShippedPlugin(URLS, "auth");
  site = await prepareShippedPluginSite(URLS, auth);
  await site.admin(FORMAT_ONE);
  await seedFormatOne();
  // The format-1 site is live: its last Publish live pointed both databases.
  await site.release();
  pointersBefore = await site.pointers();
  // The update: the Owner approves the new release, the loader moves the
  // data and carries the live settings into the live state. The publisher's
  // drain follows, as after any admin write; nobody stages or publishes.
  await site.approve(auth);
  await site.admin();
  await site.drain();
  await site.gateway();
}, 180_000);

afterAll(async () => {
  await site?.restore();
}, 120_000);

describe("an install with format-1 data updates (#1893)", () => {
  it("serves visitors without a Stage or Publish live: the pointers did not move", async () => {
    expect(pointersBefore.live).toBeDefined();
    expect(await site.pointers()).toEqual(pointersBefore);
  });

  it("moves the old accounts and sessions into the format-2 tables", async () => {
    const sessions = await site.onPublic(
      (tx) => tx`SELECT account_id::text AS account_id FROM plugin_auth.sessions`,
    );
    expect(sessions).toEqual([{ account_id: OLD.id }]);
    const left = await site.onPublic(
      (tx) =>
        tx`SELECT table_name FROM information_schema.tables
           WHERE table_schema = 'plugin_auth' AND table_name IN ('public_users', 'visitor_sessions')`,
    );
    expect(left).toEqual([]);
  });

  it("lets an old account log in with its old password", async () => {
    const jar: CookieJar = new Map();
    const login = await site.call("login", { email: OLD.email, password: OLD.password }, { jar });
    expect(login.status).toBe(200);
    expect(await site.call("me", {}, { proof: false, jar })).toMatchObject({
      status: 200,
      data: { authenticated: true, confirmed: true },
    });
  });

  it("keeps the released settings: the old minimum length still holds", async () => {
    const short = await site.call("signup", { email: "short@example.com", password: "nine char" });
    expect(short.status).toBe(422);
    expect(site.gatewaySent.filter((m) => m.to === "short@example.com")).toEqual([]);
  });

  it("moved the settings and the pending proposal into the admin", async () => {
    await site.admin();
    expect(await site.run("get_auth_config", {})).toMatchObject({
      signupOpen: true,
      passwordMinLength: 10,
    });
    const pending = (await site.run("list_pending_proposals", {})) as {
      proposals: { id: string }[];
    };
    expect(pending.proposals.map((p) => p.id)).toEqual([PROPOSAL]);
    await site.gateway();
  });
});

describe("visitors sign up, log in and reset on the live gateway (#1893)", () => {
  const jar: CookieJar = new Map();

  it("signs up with a signed verification mail; the link verifies", async () => {
    site.gatewaySent.length = 0;
    const signup = await site.call("signup", { email: "Kim@Example.com", password: KIM.password });
    expect(signup).toEqual({ status: 200, data: { awaitingVerification: true } });
    expect(site.gatewaySent.map((m) => [m.to, m.subject])).toEqual([
      [KIM.email, "Confirm your e-mail address"],
    ]);
    const token = tokenOf(site.gatewaySent, KIM.email, "verify_email");
    expect(await site.call("verify_email", { token, password: KIM.password })).toEqual({
      status: 200,
      data: { verified: true },
    });
  });

  it("logs in, knows the visitor, logs out", async () => {
    const login = await site.call("login", { email: KIM.email, password: KIM.password }, { jar });
    expect(login.status).toBe(200);
    // #1343 — the session lives in `__session` alone, the one cookie
    // Firebase Hosting forwards to the gateway: the jar sends nothing else.
    expect([...jar.keys()]).toEqual(["__session"]);
    expect(await site.call("me", {}, { proof: false, jar })).toMatchObject({
      status: 200,
      data: { authenticated: true, confirmed: true },
    });
    expect((await site.call("logout", {}, { proof: false, jar })).status).toBe(200);
    expect(jar.has("__session")).toBe(false);
    expect(await site.call("me", {}, { proof: false, jar })).toMatchObject({
      status: 200,
      data: { authenticated: false },
    });
  });

  it("resets the password with the mailed link", async () => {
    site.gatewaySent.length = 0;
    const unknown = await site.call("request_password_reset", { email: "nobody@example.com" });
    const known = await site.call("request_password_reset", { email: KIM.email });
    expect(unknown).toEqual(known);
    expect(site.gatewaySent.map((m) => [m.to, m.subject])).toEqual([
      [KIM.email, "Reset your password"],
    ]);
    const token = tokenOf(site.gatewaySent, KIM.email, "reset_password");
    expect(await site.call("reset_password", { token, newPassword: "a brand new secret" })).toEqual(
      { status: 200, data: { reset: true } },
    );
    expect(
      (await site.call("login", { email: KIM.email, password: "a brand new secret" })).status,
    ).toBe(200);
    KIM.password = "a brand new secret";
  });
});

describe("the Owner's Accounts panel (#1893)", () => {
  it("collects the accounts: the address lives in the admin only", async () => {
    await site.admin();
    expect(await account(KIM.email)).toMatchObject({ status: "confirmed" });
    expect(await account(OLD.email)).toMatchObject({ status: "confirmed" });
    const outside = await site.onPublic(
      (tx) => tx`SELECT email FROM plugin_auth.accounts WHERE email IS NOT NULL`,
    );
    expect(outside).toEqual([]);
  });

  it("blocks an account: its login is refused at once; unblocking lets it in again", async () => {
    const kim = await account(KIM.email);
    await site.run("block_account", { accountId: kim?.id });
    await site.gateway();
    const blocked = await site.call("login", { email: KIM.email, password: KIM.password });
    expect(blocked.status).not.toBe(200);
    await site.admin();
    await site.run("unblock_account", { accountId: kim?.id });
    await site.gateway();
    expect((await site.call("login", { email: KIM.email, password: KIM.password })).status).toBe(
      200,
    );
  });

  it("deletes an account and its sessions", async () => {
    await site.admin();
    const kim = await account(KIM.email);
    expect(await site.run("delete_account", { accountId: kim?.id })).toMatchObject({
      email: KIM.email,
      deleted: true,
    });
    expect(await account(KIM.email)).toBeUndefined();
    await site.gateway();
    const gone = await site.call("login", { email: KIM.email, password: KIM.password });
    expect(gone.status).not.toBe(200);
  });
});
