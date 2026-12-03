// SPDX-License-Identifier: MPL-2.0
//
// CLAUDE: do not regenerate this file. The visitor login core is locked
// from AI regeneration (CMS_REQUIREMENTS §14.9, CLAUDE.md §2): AI
// configures it (auth_config behind the §11.A gate), never rewrites it.
// Epic #1893 wrote this format-2 form of the #1334 core with the
// maintainer's approval of 2026-12-02 (E5): the same flows and bounds,
// over tables whose rows the admin collects.

/**
 * Core building block `visitor-auth.*` for a plugin of manifest format 2
 * (docs/plugin-tables.md). The tables are the ones
 * `PUBLIC_BLOCK_TABLE_CONTRACTS` names:
 *
 * - `accounts` (both): the address goes to the admin with the next
 *   collect; outside stay only the checks: the address hash, the password
 *   hash, `confirmed_at` and `blocked`;
 * - `sessions`, `verification_tokens`, `reset_tokens`, `login_throttle`
 *   (both): every column a check, kept until its `expires_at`;
 * - `auth_config` (publish release): read from the released rows.
 *
 * Every lookup is by hash, so the gateway never reads an address. The
 * flows are the format-1 core's (`visitor-auth.ts`): one answer and one
 * response time for every address, verification before the first login,
 * a per-address login throttle, single-use links. A blocked account
 * cannot log in and its session ends. Mails are declared mails of the
 * plugin (`on: { send: true }`): the block names them and the mail
 * framework sends them after the write (`visitor-write-hooks.ts`).
 */

import {
  authConfigRow,
  LOGIN_THROTTLE_MAX_FAILURES,
  LOGIN_THROTTLE_WINDOW_MS,
  type LoginThrottleRow,
  loginThrottleOf,
  loginThrottleWindowOpen,
  normaliseVisitorEmail,
  PASSWORD_MIN_LENGTH_CEILING,
  PASSWORD_MIN_LENGTH_FLOOR,
  type PluginQuery,
  PublicOperationError,
  sha256HexOf,
  type visitorAuthInputs,
} from "@caelo-cms/plugin-sdk";
import type { z } from "zod";
import type { PublicRunContext } from "../public-run-context.js";
import type { BlockMail } from "../visitor-write-hooks.js";
import {
  answerAtFloor,
  DUMMY_PASSWORD_HASH,
  EMAIL_VERIFICATION_DURATION_MS,
  hashPassword,
  isDeliverableEmail,
  makeToken,
  PASSWORD_RESET_DURATION_MS,
  RESET_REQUEST_ANSWER,
  SESSION_DURATION_MS,
  SIGNUP_ANSWER,
  verifyPassword,
  withHashSlot,
} from "./visitor-auth-core.js";

/** A format-2 block: it may name mails to send through `mails`. */
export type TablesBlockFn = (
  ctx: PublicRunContext,
  args: unknown,
  options: Readonly<Record<string, unknown>>,
  mails: BlockMail[],
) => Promise<unknown>;

interface Account {
  readonly id: string;
  readonly password_hash: string;
  readonly confirmed_at: string | null;
  readonly blocked: boolean | null;
}

/** The released `auth_config` columns. */
const releasedAuthConfig = authConfigRow.pick({ signup_open: true, password_min_length: true });

/** The released `auth_config` row; none released, or an invalid one, is a loud error. */
async function authConfig(
  ctx: PublicRunContext,
  op: string,
): Promise<z.infer<typeof releasedAuthConfig>> {
  if (!ctx.adminQuery)
    throw new Error(`${op}: this call has no handle on the released auth_config`);
  const row = (await ctx.adminQuery.list("auth_config", { limit: 1 }))[0];
  if (!row)
    throw new Error(
      `${op}: auth_config has no released row — set the sign-up settings and Publish live (Stage for the staging site)`,
    );
  const parsed = releasedAuthConfig.safeParse(row);
  if (!parsed.success)
    throw new Error(
      `${op}: the released auth_config is invalid (${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}) — set password_min_length ${PASSWORD_MIN_LENGTH_FLOOR}..${PASSWORD_MIN_LENGTH_CEILING} and publish again`,
    );
  return parsed.data;
}

/** The account of an address hash, if any. */
async function accountOf(q: PluginQuery, emailHash: string): Promise<Account | undefined> {
  const rows = await q.list<"accounts", Account>("accounts", { email_hash: emailHash, limit: 1 });
  return rows[0];
}

async function recordLoginFailure(
  q: PluginQuery,
  emailHash: string,
  row: LoginThrottleRow | undefined,
): Promise<void> {
  let current = row;
  for (let attempt = 0; attempt < 8; attempt++) {
    const now = Date.now();
    const window = {
      window_started_at: new Date(now).toISOString(),
      expires_at: new Date(now + LOGIN_THROTTLE_WINDOW_MS).toISOString(),
    };
    if (!current) {
      try {
        await q.insert("login_throttle", { email_hash: emailHash, failures: 1, ...window });
        return;
      } catch (e) {
        // The unique outside index: a concurrent failure counted first.
        current = await loginThrottleOf(q, emailHash);
        if (!current) throw e;
        continue;
      }
    }
    const patch = loginThrottleWindowOpen(current, now)
      ? { failures: current.failures + 1 }
      : { failures: 1, ...window };
    if (
      await q.compareAndSwap("login_throttle", current.id, { failures: current.failures }, patch)
    ) {
      return;
    }
    current = await loginThrottleOf(q, emailHash);
  }
  throw new Error("login: the failed attempt could not be counted (contended), refusing");
}

/** Delete every row of `table` that belongs to the account, page by page. */
async function deleteAllOf(
  q: PluginQuery,
  table: "sessions" | "verification_tokens",
  accountId: string,
  keep?: string,
): Promise<void> {
  for (;;) {
    const page = (
      await q.list<typeof table, { id: string }>(table, { account_id: accountId, limit: 1000 })
    ).filter((r) => r.id !== keep);
    if (page.length === 0) return;
    for (const r of page) await q.delete(table, r.id);
  }
}

/** Issue a session and hand its token to the gateway's HttpOnly cookie. */
async function startSession(ctx: PublicRunContext, accountId: string): Promise<void> {
  const token = makeToken();
  const expiresAt = new Date(Date.now() + SESSION_DURATION_MS).toISOString();
  await ctx.query.insert("sessions", {
    account_id: accountId,
    token_hash: await sha256HexOf(token),
    expires_at: expiresAt,
  });
  ctx.visitor.setSession?.({ sessionToken: token, expiresAt });
}

/** Store a verification token carrying the password to set, and name its mail. */
async function queueVerification(
  ctx: PublicRunContext,
  mails: BlockMail[],
  accountId: string,
  to: string,
  passwordHash: string,
): Promise<void> {
  const token = makeToken();
  await ctx.query.insert("verification_tokens", {
    account_id: accountId,
    token_hash: await sha256HexOf(token),
    // The password of THIS sign-up: whoever proves the inbox with this
    // link sets it, so a squatter's earlier sign-up never gets one.
    password_hash: passwordHash,
    expires_at: new Date(Date.now() + EMAIL_VERIFICATION_DURATION_MS).toISOString(),
  });
  mails.push({ mail: "verify_email", to, token });
}

/** Claim a single-use token row atomically (`used_at` from null to now). */
function claimToken(
  q: PluginQuery,
  table: "reset_tokens" | "verification_tokens",
  id: string,
): Promise<boolean> {
  return q.compareAndSwap(table, id, { used_at: null }, { used_at: new Date().toISOString() });
}

type Credentials = z.infer<(typeof visitorAuthInputs)["credentials"]>;
type Verify = z.infer<(typeof visitorAuthInputs)["verify"]>;
type EmailOnly = z.infer<(typeof visitorAuthInputs)["email"]>;
type Reset = z.infer<(typeof visitorAuthInputs)["reset"]>;

/**
 * Sign-up, verified by mail before the first login. One answer and one
 * response time for every address: a new address gets an account and a
 * verification mail, a verified one a note that it has an account, an
 * unverified one a new verification mail. No session is issued.
 */
const signup: TablesBlockFn = async (ctx, args, _options, mails) => {
  const startedAt = Date.now();
  const input = args as Credentials;
  const email = normaliseVisitorEmail(input.email);
  if (!isDeliverableEmail(email)) throw new PublicOperationError("signup: invalid email");
  const cfg = await authConfig(ctx, "signup");
  if (!cfg.signup_open) throw new PublicOperationError("signup: registration is closed");
  if (input.password.length < cfg.password_min_length) {
    throw new PublicOperationError(`signup: password >= ${cfg.password_min_length} chars`);
  }
  // Hashed on every path, so the work is the same for every address.
  const password_hash = await withHashSlot(() => hashPassword(input.password));
  const emailHash = await sha256HexOf(email);
  let account = await accountOf(ctx.query, emailHash);
  if (!account) {
    try {
      const r = await ctx.query.insert("accounts", { email, email_hash: emailHash, password_hash });
      await queueVerification(ctx, mails, r.id, email, password_hash);
      return answerAtFloor(startedAt, SIGNUP_ANSWER);
    } catch (e) {
      // The unique outside index on email_hash: a concurrent sign-up of
      // the same address created it first.
      account = await accountOf(ctx.query, emailHash);
      if (!account) throw e;
    }
  }
  if (account.confirmed_at) mails.push({ mail: "signup_existing_account", to: email });
  else await queueVerification(ctx, mails, account.id, email, password_hash);
  return answerAtFloor(startedAt, SIGNUP_ANSWER);
};

/**
 * Redeem a verification link: the account is confirmed and gets the
 * password chosen at that sign-up. Single-use; every other open link of
 * the account dies.
 */
const verifyEmail: TablesBlockFn = async (ctx, args) => {
  const input = args as Verify;
  const rows = await ctx.query.list<
    "verification_tokens",
    {
      id: string;
      account_id: string;
      password_hash: string;
      expires_at: string;
      used_at: string | null;
    }
  >("verification_tokens", { token_hash: await sha256HexOf(input.token), limit: 1 });
  const t = rows[0];
  if (!t || t.used_at || new Date(t.expires_at) < new Date()) {
    throw new PublicOperationError("verify_email: invalid or expired link");
  }
  // The link works only with the password of its sign-up. The slot is
  // taken before the claim, so a Busy answer does not use up the link.
  await withHashSlot(async () => {
    if (!(await verifyPassword(input.password, t.password_hash))) {
      throw new PublicOperationError("verify_email: invalid or expired link");
    }
    if (!(await claimToken(ctx.query, "verification_tokens", t.id))) {
      throw new PublicOperationError("verify_email: invalid or expired link");
    }
  });
  await ctx.query.update("accounts", t.account_id, {
    password_hash: t.password_hash,
    confirmed_at: new Date().toISOString(),
  });
  await deleteAllOf(ctx.query, "verification_tokens", t.account_id, t.id);
  return { verified: true };
};

const login: TablesBlockFn = async (ctx, args) => {
  const input = args as Credentials;
  const emailHash = await sha256HexOf(normaliseVisitorEmail(input.email));
  const throttle = await loginThrottleOf(ctx.query, emailHash);
  // Past the per-address bound, refused without hashing; known and
  // unknown addresses alike.
  if (
    throttle &&
    loginThrottleWindowOpen(throttle, Date.now()) &&
    throttle.failures >= LOGIN_THROTTLE_MAX_FAILURES
  ) {
    throw new PublicOperationError("login: too many attempts, try again later");
  }
  const account = await accountOf(ctx.query, emailHash);
  // An unknown address verifies against a dummy hash with the same
  // parameters, so the answer takes as long either way.
  const passwordOk = await withHashSlot(() =>
    verifyPassword(input.password, account?.password_hash ?? DUMMY_PASSWORD_HASH),
  );
  // Unconfirmed and blocked accounts are refused like a wrong password.
  if (!account || !passwordOk || !account.confirmed_at || account.blocked === true) {
    await recordLoginFailure(ctx.query, emailHash, throttle);
    throw new PublicOperationError("login: invalid credentials");
  }
  if (throttle) await ctx.query.delete("login_throttle", throttle.id);
  await startSession(ctx, account.id);
  return { publicUserId: account.id };
};

/** Ends the session of the HttpOnly cookie; never a token from the body. */
const logout: TablesBlockFn = async (ctx) => {
  const token = ctx.visitor.sessionToken;
  if (token) {
    const matches = await ctx.query.list<"sessions", { id: string }>("sessions", {
      token_hash: await sha256HexOf(token),
      limit: 1,
    });
    if (matches[0]) await ctx.query.delete("sessions", matches[0].id);
  }
  ctx.visitor.setSession?.(null);
  return { loggedOut: true };
};

/** The visitor of the HttpOnly session cookie: the account id and whether it is confirmed. */
const me: TablesBlockFn = async (ctx) => {
  const token = ctx.visitor.sessionToken;
  if (!token) return { authenticated: false };
  const sessions = await ctx.query.list<"sessions", { account_id: string; expires_at: string }>(
    "sessions",
    { token_hash: await sha256HexOf(token), limit: 1 },
  );
  const session = sessions[0];
  if (!session || new Date(session.expires_at) < new Date()) return { authenticated: false };
  const accounts = await ctx.query.list<"accounts", Account>("accounts", {
    id: session.account_id,
    limit: 1,
  });
  const account = accounts[0];
  if (!account || account.blocked === true) return { authenticated: false };
  return {
    authenticated: true,
    publicUserId: account.id,
    confirmed: account.confirmed_at !== null,
  };
};

/**
 * One answer and one response time for every address: a known account
 * gets a reset mail, an unknown address nothing. The mail goes to the
 * typed address, which is the account's: its hash matched.
 */
const requestPasswordReset: TablesBlockFn = async (ctx, args, _options, mails) => {
  const startedAt = Date.now();
  const input = args as EmailOnly;
  const email = normaliseVisitorEmail(input.email);
  const account = await accountOf(ctx.query, await sha256HexOf(email));
  if (account && account.blocked !== true) {
    const token = makeToken();
    await ctx.query.insert("reset_tokens", {
      account_id: account.id,
      token_hash: await sha256HexOf(token),
      expires_at: new Date(Date.now() + PASSWORD_RESET_DURATION_MS).toISOString(),
    });
    mails.push({ mail: "password_reset", to: email, token });
  }
  return answerAtFloor(startedAt, RESET_REQUEST_ANSWER);
};

const resetPassword: TablesBlockFn = async (ctx, args) => {
  const input = args as Reset;
  const cfg = await authConfig(ctx, "reset_password");
  if (input.newPassword.length < cfg.password_min_length) {
    throw new PublicOperationError(`reset_password: password >= ${cfg.password_min_length} chars`);
  }
  const matches = await ctx.query.list<
    "reset_tokens",
    { id: string; account_id: string; expires_at: string; used_at: string | null }
  >("reset_tokens", { token_hash: await sha256HexOf(input.token), limit: 1 });
  const t = matches[0];
  if (!t || t.used_at || new Date(t.expires_at) < new Date()) {
    throw new PublicOperationError("reset_password: invalid or expired token");
  }
  // The slot first: a Busy answer must not have used up the token.
  await withHashSlot(async () => {
    if (!(await claimToken(ctx.query, "reset_tokens", t.id))) {
      throw new PublicOperationError("reset_password: invalid or expired token");
    }
    const password_hash = await hashPassword(input.newPassword);
    // The link came by mail, so it proves the inbox like a verification.
    await ctx.query.update("accounts", t.account_id, {
      password_hash,
      confirmed_at: new Date().toISOString(),
    });
  });
  // A reset is the recovery path for a compromised account: every session
  // issued under the old password dies with it.
  await deleteAllOf(ctx.query, "sessions", t.account_id);
  ctx.visitor.setSession?.(null);
  return { reset: true };
};

/** The `visitor-auth.*` blocks of manifest format 2. */
export const VISITOR_AUTH_TABLE_BLOCKS: Readonly<Record<string, TablesBlockFn>> = {
  "visitor-auth.signup": signup,
  "visitor-auth.verify-email": verifyEmail,
  "visitor-auth.login": login,
  "visitor-auth.logout": logout,
  "visitor-auth.me": me,
  "visitor-auth.request-password-reset": requestPasswordReset,
  "visitor-auth.reset-password": resetPassword,
};
