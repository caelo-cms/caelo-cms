// SPDX-License-Identifier: MPL-2.0
//
// CLAUDE: do not regenerate this file. AI configures it via the
// auth_config table behind the §11.A propose/execute gate
// (`propose_auth_config` op); the security-sensitive code (password
// hashing, session token generation, token comparison) stays
// human-authored. CMS_REQUIREMENTS §14.9 + CLAUDE.md §2 invariant:
// auth plugin core logic is locked from AI regeneration.
//
// #1334 (epic #763 E5): the maintainer approved the hardening of this core
// for that one change explicitly (bounded argon2id, no account
// enumeration, mandatory e-mail verification, atomic tokens, normalised
// addresses, cookie-only sessions, per-account login throttle).

/**
 * @caelo-cms/plugin-auth — Tier-1 plugin: visitor authentication.
 *
 * Visitor sign-up, verification, login, logout, sessions and password
 * reset, email + password only (OAuth via Arctic is a follow-up).
 *
 * Manifest format 2 (epic #1893, docs/plugin-tables.md): the tables are
 * the ones the visitor-login blocks need (`PUBLIC_BLOCK_TABLE_CONTRACTS`).
 *   auth_config           — publish release: signup_open, password_min_length
 *   auth_config_proposals — admin only: the §11.A queue of AI proposals
 *   accounts              — both: the address is collected into the admin,
 *                           outside stay its hash, the password hash,
 *                           confirmed_at and blocked
 *   sessions, reset_tokens, verification_tokens, login_throttle
 *                         — both: every column a check, kept until expires_at
 *
 * Password accounts exist only with a mail transport (`requires: ["email"]`,
 * epic #763 E12), and an account logs in only after its address was
 * verified by mail. The blocks name the mails; the gateway's mail hook
 * sends them (`mails.ts`, docs/dev/mail.md).
 */

import {
  attachCaptchaProof,
  KIT_CSS,
  postPluginJson,
  setStatus,
} from "@caelo-cms/plugin-component-kit";
import {
  defineComponent,
  definePlugin,
  LOGIN_THROTTLE_MAX_FAILURES,
  type LoginThrottleRow,
  loginThrottleWindowOpen,
  normaliseVisitorEmail,
  PASSWORD_MIN_LENGTH_CEILING,
  PASSWORD_MIN_LENGTH_FLOOR,
  type PluginAdminQuery,
  type PluginContextTier1,
  type PluginTables,
  type PublicOperationDef,
  passwordMinLength,
  readAuthConfig,
  runTablesOf,
  sha256HexOf,
  visitorAuthInputs,
  z,
} from "@caelo-cms/plugin-sdk";
import { authMails } from "./mails.js";

/**
 * #1340 — the visitor operations (sign-up, verification, login, logout,
 * `me`, password reset) are core's `visitor-auth` building block
 * (packages/plugin-host/src/public-blocks/visitor-auth-tables.ts), run
 * from this plugin's declarations in the gateway; no code of this plugin
 * answers a visitor. What stays here is the Owner's side: the
 * configuration behind the §11.A gate, lifting a lockout, and the
 * accounts (block, unblock, delete).
 */

const authConfigArgs = z.object({ signupOpen: z.boolean(), passwordMinLength }).strict();
const proposalArgs = z.object({ proposalId: z.string().uuid() }).strict();
const rejectArgs = z
  .object({ proposalId: z.string().uuid(), reason: z.string().max(2000).optional() })
  .strict();
const accountArgs = z.object({ accountId: z.string().uuid() }).strict();
const listAccountsArgs = z
  .object({
    environment: z.enum(["live", "staging"]).optional(),
    /** The page's cursor: accounts created before this time. */
    before: z.string().datetime({ offset: true }).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict();

function issuesOf(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
}

/** Parse an operation's input, or throw naming what is wrong. */
function parseArgs<T>(schema: z.ZodType<T>, op: string, args: unknown, hint: string): T {
  const parsed = schema.safeParse(args);
  if (!parsed.success)
    throw new Error(`${op}: invalid input (${issuesOf(parsed.error)}) — ${hint}`);
  return parsed.data;
}

function parseAuthConfigArgs(op: string, args: unknown): z.infer<typeof authConfigArgs> {
  return parseArgs(
    authConfigArgs,
    op,
    args,
    `passwordMinLength must be an integer ${PASSWORD_MIN_LENGTH_FLOOR}..${PASSWORD_MIN_LENGTH_CEILING}`,
  );
}

/** The plugin's tables; the host attaches them to every admin-side call. */
function tablesOf(ctx: PluginContextTier1, op: string): PluginAdminQuery {
  if (!ctx.adminQuery)
    throw new Error(`${op}: the auth plugin's tables are not attached to this call`);
  return ctx.adminQuery;
}

const both = (checks: Readonly<Record<string, "row" | { readonly until: string }>>) =>
  ({ both: { within: "1h", checks } }) as const;
const untilExpiry = { until: "expires_at" } as const;
/** Visitor rows a day per table and environment: sign-ups and logins stay far below. */
const DAILY_CAP = 5000;

/**
 * The tables, exactly as the visitor-login blocks need them
 * (`PUBLIC_BLOCK_TABLE_CONTRACTS`), plus the admin indexes the Owner's
 * side reads by.
 */
const TABLES = {
  auth_config: {
    description:
      "The sign-up settings: whether visitors may create accounts, and the shortest password. Visitors get them with the next Publish live.",
    columns: { signup_open: "bool", password_min_length: "int", updated_at: "timestamp" },
    direction: { publish: { when: "release", columns: ["signup_open", "password_min_length"] } },
  },
  /**
   * P12 review-pass #4 — the §11.A propose/execute split. The AI queues a
   * proposal here; an Owner approves it (`execute_proposal`) or rejects
   * it at /settings/auth/pending. Operational state, so without a draft.
   */
  auth_config_proposals: {
    description: "Changes to the sign-up settings the AI proposed, waiting for the Owner.",
    columns: {
      proposed_signup_open: "bool",
      proposed_password_min_length: "int",
      proposed_by: "string",
      status: "enum:pending,applied,rejected",
      decided_at: "timestamp_nullable",
      reason: "text",
    },
    direction: { adminOnly: { draft: false } },
    indexes: [["status", "created_at"]],
  },
  accounts: {
    description:
      "Visitor accounts: the address (only in the admin), and outside only its hash, the password hash, when it was confirmed and whether the Owner blocked it.",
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
    dailyCap: DAILY_CAP,
    // Outside: the blocks find an account by its address hash. Admin: the
    // Accounts panel pages all environments by age.
    indexes: [{ columns: ["email_hash"], unique: true, outside: true }, ["created_at"]],
  },
  sessions: {
    description: "Visitor sessions: the hash of the cookie's token, for 30 days.",
    columns: { account_id: "uuid", token_hash: "hash", expires_at: "timestamp" },
    direction: both({ account_id: untilExpiry, token_hash: untilExpiry, expires_at: untilExpiry }),
    visitors: { insert: ["account_id", "token_hash", "expires_at"], delete: true },
    team: { delete: true },
    retention: { live: "30d" },
    dailyCap: DAILY_CAP,
    indexes: [
      { columns: ["token_hash"], outside: true },
      { columns: ["account_id"], outside: true },
      ["account_id"],
    ],
  },
  reset_tokens: {
    description: "Password reset links (their hash), each valid once for one hour.",
    columns: {
      account_id: "uuid",
      token_hash: "hash",
      expires_at: "timestamp",
      used_at: "timestamp_nullable",
    },
    direction: both({
      account_id: untilExpiry,
      token_hash: untilExpiry,
      expires_at: untilExpiry,
      used_at: untilExpiry,
    }),
    visitors: { insert: ["account_id", "token_hash", "expires_at"], update: ["used_at"] },
    team: { delete: true },
    retention: { live: "30d" },
    dailyCap: DAILY_CAP,
    indexes: [{ columns: ["token_hash"], outside: true }, ["account_id"]],
  },
  verification_tokens: {
    description:
      "Sign-up confirmation links (their hash) with the password the sign-up chose, each valid once.",
    columns: {
      account_id: "uuid",
      token_hash: "hash",
      password_hash: "hash",
      expires_at: "timestamp",
      used_at: "timestamp_nullable",
    },
    direction: both({
      account_id: untilExpiry,
      token_hash: untilExpiry,
      password_hash: untilExpiry,
      expires_at: untilExpiry,
      used_at: untilExpiry,
    }),
    visitors: {
      insert: ["account_id", "token_hash", "password_hash", "expires_at"],
      update: ["used_at"],
      delete: true,
    },
    team: { delete: true },
    retention: { live: "30d" },
    dailyCap: DAILY_CAP,
    indexes: [
      { columns: ["token_hash"], outside: true },
      { columns: ["account_id"], outside: true },
      ["account_id"],
    ],
  },
  /** #1334 — failed logins per address hash (known or not) and window. */
  login_throttle: {
    description: "Failed logins per address hash in the current 15-minute window.",
    columns: {
      email_hash: "hash",
      failures: "int",
      window_started_at: "timestamp",
      expires_at: "timestamp",
    },
    direction: both({
      email_hash: untilExpiry,
      failures: untilExpiry,
      window_started_at: untilExpiry,
      expires_at: untilExpiry,
    }),
    visitors: {
      insert: ["email_hash", "failures", "window_started_at", "expires_at"],
      update: ["failures", "window_started_at", "expires_at"],
      delete: true,
    },
    team: { delete: true },
    retention: { live: "30d" },
    dailyCap: DAILY_CAP,
    // Outside: one row per address (the login block). Admin: the unlock.
    indexes: [{ columns: ["email_hash"], unique: true, outside: true }, ["email_hash"]],
  },
} as const satisfies PluginTables;

/**
 * One visitor operation run by a visitor-login block. Its `reads` and
 * `writes` are exactly the tables the block reaches (`runTablesOf`), so
 * the declaration the Owner approves cannot drift from the block.
 */
function blockOperation(
  op: Omit<PublicOperationDef, "reads" | "writes" | "run"> & {
    readonly block: Extract<PublicOperationDef["run"], { action: "block" }>["block"];
  },
): PublicOperationDef {
  const { block, ...rest } = op;
  const run = { action: "block", block } as const;
  const used = runTablesOf(run, TABLES);
  return {
    ...rest,
    reads: [...used.reads],
    ...(rest.kind === "write" ? { writes: [...used.writes] } : {}),
    run,
  };
}

/** An account as the Owner's side reads it. */
interface AccountRow {
  readonly id: string;
  readonly email: string | null;
  readonly confirmed_at: string | null;
  readonly blocked: boolean | null;
  readonly environment: "live" | "staging";
  readonly created_at: string;
}

/** The account of `accountId`, or a loud error naming the next step. */
async function accountOf(q: PluginAdminQuery, op: string, accountId: string): Promise<AccountRow> {
  const row = (await q.list<"accounts", AccountRow>("accounts", { id: accountId, limit: 1 }))[0];
  if (!row) throw new Error(`${op}: no account ${accountId} — list the accounts again`);
  return row;
}

/** The address an operator reads for an account; an account always has one once collected. */
const addressOf = (row: AccountRow): string => row.email ?? row.id;

/** Delete every row of `table` that belongs to the account, page by page. */
async function deleteRowsOfAccount(
  q: PluginAdminQuery,
  table: "sessions" | "reset_tokens" | "verification_tokens",
  accountId: string,
): Promise<number> {
  // Rows still outside first: a token the admin has not seen would outlive its account.
  await q.collectNow(table);
  let deleted = 0;
  for (;;) {
    const page = await q.list<typeof table, { id: string }>(table, {
      account_id: accountId,
      limit: 1000,
    });
    if (page.length === 0) return deleted;
    for (const r of page) await q.delete(table, r.id);
    deleted += page.length;
  }
}

/** Write the auth_config singleton (seeded by `onActivate`). */
async function writeAuthConfig(
  q: PluginAdminQuery,
  input: z.infer<typeof authConfigArgs>,
): Promise<void> {
  const values = {
    signup_open: input.signupOpen,
    password_min_length: input.passwordMinLength,
    updated_at: new Date().toISOString(),
  };
  const existing = await q.list<"auth_config", { id: string }>("auth_config", { limit: 1 });
  if (existing[0]) await q.update("auth_config", existing[0].id, values);
  else await q.insert("auth_config", values);
}

/** The address whose login lockout the site's admin lifts. */
const unlockInput = z.object({ email: visitorAuthInputs.email.shape.email }).strict();

export default definePlugin<PluginContextTier1>({
  slug: "auth",
  version: "2.0.0",
  tier: 1,
  manifestFormat: 2,
  schema: {},
  tables: TABLES,
  requestedCapabilities: ["chat_runner_tools", "email"],
  /**
   * #1334 (E12) — password accounts only with a mail transport: an account
   * logs in only after the link in its verification mail was opened.
   */
  requires: ["email"],
  /** Sign-up confirmations and reset links: one per sign-up or reset request. */
  capabilityConstraints: { email: { maxDailySends: 2000 } },
  /** The mails the visitor-login blocks name (mails.ts). */
  mails: authMails,
  /** Seed the auth_config singleton with the documented defaults (signup
   *  open, 8-char minimum). Idempotent; read paths never seed. */
  onActivate: async (ctx) => {
    const q = tablesOf(ctx, "onActivate");
    const existing = await q.list("auth_config", { limit: 1 });
    if (existing.length === 0) {
      await writeAuthConfig(q, { signupOpen: true, passwordMinLength: PASSWORD_MIN_LENGTH_FLOOR });
    }
  },
  /** Visitor-facing surface (default deny — everything else is
   *  refused a visitor-context dispatch). */
  //
  // #1332 — the declarative contract: shapes, captcha, rate limits and
  // table access. Every write here needs a proof-of-work bound to it,
  // login and both reset steps included (#763 M2).
  publicOperations: [
    blockOperation({
      name: "signup",
      kind: "write",
      input: visitorAuthInputs.credentials,
      rateLimit: { max: 5, windowSeconds: 60 },
      block: "visitor-auth.signup",
    }),
    blockOperation({
      name: "verify_email",
      kind: "write",
      input: visitorAuthInputs.verify,
      rateLimit: { max: 10, windowSeconds: 60 },
      block: "visitor-auth.verify-email",
    }),
    blockOperation({
      name: "login",
      kind: "write",
      input: visitorAuthInputs.credentials,
      rateLimit: { max: 10, windowSeconds: 60 },
      block: "visitor-auth.login",
    }),
    blockOperation({
      name: "logout",
      kind: "write",
      input: visitorAuthInputs.session,
      // Ends only the caller's own session; the rate limit guards it.
      captcha: "none",
      rateLimit: { max: 30, windowSeconds: 60 },
      block: "visitor-auth.logout",
    }),
    blockOperation({
      name: "me",
      kind: "read",
      input: visitorAuthInputs.session,
      captcha: "none",
      rateLimit: { max: 60, windowSeconds: 60 },
      block: "visitor-auth.me",
    }),
    blockOperation({
      name: "request_password_reset",
      kind: "write",
      input: visitorAuthInputs.email,
      rateLimit: { max: 3, windowSeconds: 60 },
      block: "visitor-auth.request-password-reset",
    }),
    blockOperation({
      name: "reset_password",
      kind: "write",
      input: visitorAuthInputs.reset,
      rateLimit: { max: 5, windowSeconds: 60 },
      block: "visitor-auth.reset-password",
    }),
  ],
  operations: {
    /**
     * #1334 (maintainer decision 2026-11-04) — the site's admin lifts the
     * login lockout of one address before its window ends (a visitor who
     * mistyped their password five times). Routine and reversible: the
     * next failed logins count from zero again. Admin side only (the Owner
     * panel and the AI tool); visitors never reach it. Audited by the host
     * like every admin-side operation (input digest, no address).
     */
    unlock_login: async (ctx, args) => {
      const parsed = unlockInput.safeParse(args);
      if (!parsed.success) {
        throw new Error(
          "unlock_login: invalid input — pass { email } with the address exactly as the visitor signs in",
        );
      }
      const q = tablesOf(ctx, "unlock_login");
      // A failure counted minutes ago may still be outside only.
      await q.collectNow("login_throttle");
      const emailHash = await sha256HexOf(normaliseVisitorEmail(parsed.data.email));
      // One row per environment at most (the outside unique index).
      const rows = await q.list<"login_throttle", LoginThrottleRow>("login_throttle", {
        email_hash: emailHash,
        limit: 10,
      });
      if (rows.length === 0) return { unlocked: false, wasLocked: false };
      const now = Date.now();
      const wasLocked = rows.some(
        (row) => loginThrottleWindowOpen(row, now) && row.failures >= LOGIN_THROTTLE_MAX_FAILURES,
      );
      // The delete reaches the outside row before the call returns.
      for (const row of rows) await q.delete("login_throttle", row.id);
      return { unlocked: true, wasLocked };
    },

    /**
     * The Accounts panel: every account, newest first, after the rows
     * still outside were collected. The address lives only here, in the
     * admin; the gateway knows only its hash.
     */
    list_accounts: async (ctx, args) => {
      const input = parseArgs(
        listAccountsArgs,
        "list_accounts",
        args,
        "pass { environment?: 'live' | 'staging', before?: ISO time, limit?: 1..200 }",
      );
      const q = tablesOf(ctx, "list_accounts");
      await q.collectNow("accounts");
      const limit = input.limit ?? 50;
      const rows = await q.list<"accounts", AccountRow>("accounts", {
        ...(input.environment ? { environment: input.environment } : {}),
        ...(input.before ? { before: input.before } : {}),
        orderBy: "created_at",
        orderDir: "desc",
        limit: limit + 1,
      });
      return {
        accounts: rows.slice(0, limit).map((r) => ({
          id: r.id,
          email: r.email,
          environment: r.environment,
          created_at: r.created_at,
          confirmed_at: r.confirmed_at,
          blocked: r.blocked === true,
          status: r.blocked === true ? "blocked" : r.confirmed_at ? "confirmed" : "unconfirmed",
        })),
        hasMore: rows.length > limit,
      };
    },

    /**
     * Block an account: it can no longer log in, and its open session
     * stops counting (the blocks read `blocked`). Reversible with
     * `unblock_account`. The flag reaches the gateway before this returns.
     */
    block_account: async (ctx, args) => {
      const { accountId } = parseArgs(accountArgs, "block_account", args, "pass { accountId }");
      const q = tablesOf(ctx, "block_account");
      const row = await accountOf(q, "block_account", accountId);
      await q.update("accounts", row.id, { blocked: true });
      return { email: addressOf(row), blocked: true };
    },

    /** Lift a block: the account logs in again with its password. */
    unblock_account: async (ctx, args) => {
      const { accountId } = parseArgs(accountArgs, "unblock_account", args, "pass { accountId }");
      const q = tablesOf(ctx, "unblock_account");
      const row = await accountOf(q, "unblock_account", accountId);
      await q.update("accounts", row.id, { blocked: false });
      return { email: addressOf(row), blocked: false };
    },

    /**
     * Delete an account with its sessions and open links, here and
     * outside. Not reversible: the visitor signs up again to come back.
     */
    delete_account: async (ctx, args) => {
      const { accountId } = parseArgs(accountArgs, "delete_account", args, "pass { accountId }");
      const q = tablesOf(ctx, "delete_account");
      const row = await accountOf(q, "delete_account", accountId);
      for (const table of ["sessions", "reset_tokens", "verification_tokens"] as const)
        await deleteRowsOfAccount(q, table, row.id);
      await q.delete("accounts", row.id);
      return { email: addressOf(row), deleted: true };
    },

    /**
     * `get_auth_config` — read the singleton auth_config row (seeded by
     * `onActivate`; a missing or out-of-range row is a loud error). It is
     * the draft: visitors get it with the next Publish live.
     */
    get_auth_config: async (ctx, _args) => {
      const row = await readAuthConfig(tablesOf(ctx, "get_auth_config"), "get_auth_config");
      return {
        id: row.id,
        signupOpen: row.signup_open,
        passwordMinLength: row.password_min_length,
        updatedAt: row.updated_at ?? null,
      };
    },

    /**
     * `apply_auth_config` — Owner-direct write of the singleton row.
     * Bypasses the propose flow because the Owner UI is the authority.
     * AI must use `propose_auth_config`. Like every release table, the
     * change reaches visitors with the next Publish live.
     */
    apply_auth_config: async (ctx, args) => {
      const input = parseAuthConfigArgs("apply_auth_config", args);
      await writeAuthConfig(tablesOf(ctx, "apply_auth_config"), input);
      return { applied: true };
    },

    /**
     * P12 review-pass #4 — the §11.A propose op. AI calls this; the row
     * lands at status='pending' in `auth_config_proposals`. The operator
     * approves at /settings/auth/pending, which calls `execute_proposal`.
     * No AI tool names `execute_proposal`.
     */
    propose_auth_config: async (ctx, args) => {
      const input = parseAuthConfigArgs("propose_auth_config", args);
      const r = await tablesOf(ctx, "propose_auth_config").insert("auth_config_proposals", {
        proposed_signup_open: input.signupOpen,
        proposed_password_min_length: input.passwordMinLength,
        // The actor that proposed it. Not a visitor operation, so this was
        // never a visitor id (outside the gateway ctx.visitor.id is the
        // system placeholder).
        proposed_by: ctx.invocation.actorId,
        status: "pending",
        reason: "",
      });
      return {
        proposalId: r.id,
        status: "pending" as const,
        message: "Owner reviews queued proposals at /settings/auth/pending.",
      };
    },

    list_pending_proposals: async (ctx, _args) => {
      const rows = await tablesOf(ctx, "list_pending_proposals").list<
        "auth_config_proposals",
        {
          id: string;
          proposed_signup_open: boolean;
          proposed_password_min_length: number;
          proposed_by: string;
          status: string;
          created_at: string;
        }
      >("auth_config_proposals", {
        status: "pending",
        orderBy: "created_at",
        orderDir: "desc",
        limit: 100,
      });
      return { proposals: rows };
    },

    execute_proposal: async (ctx, args) => {
      const { proposalId } = parseArgs(
        proposalArgs,
        "execute_proposal",
        args,
        "pass { proposalId }",
      );
      const q = tablesOf(ctx, "execute_proposal");
      const matches = await q.list<
        "auth_config_proposals",
        {
          id: string;
          proposed_signup_open: boolean;
          proposed_password_min_length: number;
          status: string;
        }
      >("auth_config_proposals", { id: proposalId, limit: 1 });
      const p = matches[0];
      if (!p) throw new Error("execute_proposal: proposal not found");
      if (p.status !== "pending") {
        throw new Error(`execute_proposal: proposal is ${p.status}, not pending`);
      }
      // Re-checked at apply time too: a row queued before the propose-time
      // bounds existed must not be applied out of range.
      const input = parseAuthConfigArgs("execute_proposal", {
        signupOpen: p.proposed_signup_open,
        passwordMinLength: p.proposed_password_min_length,
      });
      await writeAuthConfig(q, input);
      await q.update("auth_config_proposals", p.id, {
        status: "applied",
        decided_at: new Date().toISOString(),
      });
      return { applied: true };
    },

    reject_proposal: async (ctx, args) => {
      const input = parseArgs(rejectArgs, "reject_proposal", args, "pass { proposalId, reason? }");
      await tablesOf(ctx, "reject_proposal").update("auth_config_proposals", input.proposalId, {
        status: "rejected",
        reason: input.reason ?? "",
        decided_at: new Date().toISOString(),
      });
      return { rejected: true };
    },
  },
  /** The Owner's view of visitor accounts, and the lockout lift (#1334). */
  adminPanels: [
    {
      slug: "accounts",
      title: "Accounts",
      description:
        "The visitors who signed up on the site: block, unblock or delete an account, or unlock a login.",
      icon: "users",
      permission: "settings.write",
      sections: [
        {
          kind: "table",
          id: "accounts",
          title: "Visitor accounts",
          description:
            "Newest first. A blocked account cannot log in until you unblock it; deleting removes it with its sessions and open links.",
          operation: "list_accounts",
          rowsKey: "accounts",
          rowKey: "id",
          environments: { arg: "environment" },
          paging: {
            pageSize: 50,
            limitArg: "limit",
            cursor: { arg: "before", key: "created_at" },
            hasMoreKey: "hasMore",
          },
          columns: [
            { key: "email", label: "E-mail address", format: "text" },
            {
              key: "status",
              label: "Status",
              format: "badge",
              badgeVariants: {
                confirmed: "default",
                unconfirmed: "secondary",
                blocked: "destructive",
              },
            },
            { key: "created_at", label: "Signed up", format: "datetime" },
          ],
          rowActions: [
            {
              id: "block",
              label: "Block",
              operation: "block_account",
              rowArgs: { accountId: "id" },
              variant: "outline",
              when: [{ key: "blocked", in: [false] }],
              confirm: {
                title: "Block this account?",
                description: "The visitor can no longer log in, until you unblock the account.",
                confirmLabel: "Block",
              },
              successMessage: "Blocked {email}.",
            },
            {
              id: "unblock",
              label: "Unblock",
              operation: "unblock_account",
              rowArgs: { accountId: "id" },
              variant: "outline",
              when: [{ key: "blocked", in: [true] }],
              successMessage: "Unblocked {email}: it can log in again.",
            },
            {
              id: "delete",
              label: "Delete",
              operation: "delete_account",
              rowArgs: { accountId: "id" },
              variant: "destructive",
              confirm: {
                title: "Delete this account?",
                description:
                  "The account, its sessions and its open links are deleted. This cannot be undone; the visitor can sign up again.",
                confirmLabel: "Delete",
              },
              successMessage: "Deleted {email}.",
            },
          ],
          emptyMessage: "No visitor has signed up yet.",
        },
        {
          kind: "form",
          id: "unlock",
          title: "Unlock a visitor's login",
          description:
            "After 5 failed logins within 15 minutes an address is locked for the rest of those 15 minutes. Unlock it now, for example after the visitor asked for help.",
          operation: "unlock_login",
          fields: [
            {
              arg: "email",
              label: "E-mail address",
              input: "text",
              required: true,
              placeholder: "visitor@example.com",
              maxLength: 254,
            },
          ],
          submitLabel: "Unlock",
          successMessage: "Done: the address can log in again.",
        },
      ],
    },
  ],
  tools: [
    {
      name: "unlock_visitor_login",
      description:
        "Lift the login lockout of one visitor address (auth plugin: 5 failed logins in 15 minutes lock that address until the window ends). Use when the operator asks to unlock a visitor, e.g. 'unlock x@y'. Reversible; the address keeps its account and password. `wasLocked: false` means it was not locked.",
      operationName: "unlock_login",
      requiredPermission: "settings.write",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["email"],
        properties: { email: { type: "string", maxLength: 254 } },
      },
    },
    {
      name: "propose_auth_config",
      description:
        "TWO-STEP: propose changes to the auth plugin's sign-up settings (signupOpen, passwordMinLength). " +
        "This only QUEUES the proposal — the operator approves it at /settings/auth/pending, and visitors get the approved settings with the next Publish live. " +
        "DO NOT claim the change is live; tell the user to review the queue.",
      operationName: "propose_auth_config",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["signupOpen", "passwordMinLength"],
        properties: {
          signupOpen: { type: "boolean" },
          passwordMinLength: { type: "integer", minimum: 8, maximum: 128 },
        },
      },
    },
  ],
  /**
   * Web Component `<caelo-auth>` — single multi-mode auth surface.
   *
   * Attributes:
   *   mode  — "login" | "signup" | "account" (default "login")
   *
   * P12 review-pass #2: the session token lives in an HttpOnly cookie
   * (set by the gateway on login/signup, cleared on logout). The
   * component never touches the token directly; it just hits
   * /api/plugin/auth/me to discover whether a session is live.
   */
  component: defineComponent({
    tag: "caelo-auth",
    shadowMode: "open",
    mounted: async (host) => {
      const root = host.shadowRoot ?? host.attachShadow({ mode: "open" });
      const mode = (host.getAttribute("mode") ?? "login") as "login" | "signup" | "account";

      const css = `${KIT_CSS} form { max-width: 24rem; }`;

      function renderLogin(): void {
        root.innerHTML = `
          <style>${css}</style>
          <form novalidate>
            <h3>Log in</h3>
            <input name="email" type="email" placeholder="you@example.com" required autocomplete="email" />
            <input name="password" type="password" placeholder="Password" required autocomplete="current-password" />
            <button type="submit">Log in</button>
            <p data-status aria-live="polite"></p>
          </form>
        `;
        const form = root.querySelector("form") as HTMLFormElement;
        const status = root.querySelector("[data-status]") as HTMLParagraphElement;
        form.addEventListener("submit", async (ev) => {
          ev.preventDefault();
          setStatus(status, "clear");
          const fd = new FormData(form);
          const captcha = await attachCaptchaProof("auth", "login").catch(() => null);
          const r = await postPluginJson("auth", "login", {
            email: fd.get("email"),
            password: fd.get("password"),
            ...(captcha ? { _caelo_captcha: captcha } : {}),
          });
          if (r.ok) {
            host.dispatchEvent(new CustomEvent("caelo-auth:login", { bubbles: true }));
            await renderAccount();
          } else {
            setStatus(
              status,
              "err",
              "Login failed. If you just signed up, confirm your address with the link we mailed you first.",
            );
          }
        });
      }

      function renderSignup(): void {
        root.innerHTML = `
          <style>${css}</style>
          <form novalidate>
            <h3>Sign up</h3>
            <input name="email" type="email" placeholder="you@example.com" required autocomplete="email" />
            <input name="password" type="password" placeholder="Password (8+ chars)" required minlength="8" maxlength="1024" autocomplete="new-password" />
            <button type="submit">Create account</button>
            <p data-status aria-live="polite"></p>
          </form>
        `;
        const form = root.querySelector("form") as HTMLFormElement;
        const status = root.querySelector("[data-status]") as HTMLParagraphElement;
        form.addEventListener("submit", async (ev) => {
          ev.preventDefault();
          setStatus(status, "clear");
          const fd = new FormData(form);
          const captcha = await attachCaptchaProof("auth", "signup").catch(() => null);
          const r = await postPluginJson("auth", "signup", {
            email: fd.get("email"),
            password: fd.get("password"),
            ...(captcha ? { _caelo_captcha: captcha } : {}),
          });
          if (r.ok) {
            // #1334 — the account works once its address is confirmed.
            host.dispatchEvent(new CustomEvent("caelo-auth:signup", { bubbles: true }));
            form.reset();
            setStatus(
              status,
              "ok",
              "Check your inbox: confirm your address with the link we sent you, then log in.",
            );
          } else {
            setStatus(status, "err", "Sign-up failed. Please check your entries and try again.");
          }
        });
      }

      async function renderAccount(): Promise<void> {
        // The gateway knows only the address's hash, so `me` names no address.
        const me = await postPluginJson<{ authenticated: boolean }>("auth", "me", {});
        if (!me.ok || !me.data?.authenticated) {
          renderLogin();
          return;
        }
        root.innerHTML = `
          <style>${css}</style>
          <div>
            <p>You are signed in.</p>
            <button type="button" class="secondary" data-logout>Log out</button>
          </div>
        `;
        const logoutBtn = root.querySelector("[data-logout]") as HTMLButtonElement;
        logoutBtn.addEventListener("click", async () => {
          await postPluginJson("auth", "logout", {});
          host.dispatchEvent(new CustomEvent("caelo-auth:logout", { bubbles: true }));
          renderLogin();
        });
      }

      if (mode === "signup") renderSignup();
      else if (mode === "account") await renderAccount();
      else renderLogin();
    },
  }),
});
