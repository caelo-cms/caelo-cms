// SPDX-License-Identifier: MPL-2.0

/**
 * The auth plugin's operations against an in-memory store with the host's
 * filter semantics (AND-combined equality, `anyOf`, the 1000-row `limit`
 * cap, an atomic `compareAndSwap`, the outside unique indexes). Test-only:
 * the real store, the collect and the publish of manifest format 2 are
 * exercised by the integration suites.
 *
 * One store stands for both twins of a table: what a visitor call writes
 * outside is what the admin reads after the collect, and an admin write
 * is what the gateway reads after the publish. The visitor call's
 * `ctx.adminQuery` reads the released auth_config; an admin call's
 * `ctx.adminQuery` applies the host's read rule for the plugin's tables
 * (`indexCheckedQuery`), so a read the host would refuse fails here too.
 */

import { registerVisitorWriteHook, runDeclaredPublicOperation } from "@caelo-cms/plugin-host";
import {
  indexCheckedQuery,
  manifestFromDefinition,
  type PluginContextTier1,
  publicOperationOf,
} from "@caelo-cms/plugin-sdk";
import plugin from "./index.js";

export type Row = Record<string, unknown> & { id: string };

const RESERVED = new Set(["limit", "orderBy", "orderDir", "since", "before", "anyOf"]);

/** The outside unique indexes of the auth tables. */
const UNIQUE: ReadonlyArray<[string, string]> = [
  ["login_throttle", "email_hash"],
  ["accounts", "email_hash"],
];

/** A mail a visitor-login block named for the mail hook. */
export interface BlockMailSent {
  readonly mail: string;
  readonly to: string;
  readonly token?: string;
}

/** The mails each world's visitor calls named, by the call's context. */
const mailsOf = new WeakMap<object, BlockMailSent[]>();
registerVisitorWriteHook("auth-test-world", async (event) => {
  mailsOf.get(event.ctx)?.push(...event.blockMails);
});

const VISITOR_WRITE = { pluginId: "00000000-0000-4000-8000-0000000a0700", pluginSlug: "auth" };

export function world(seed: Partial<Record<string, Row[]>> = {}) {
  let nextId = 0;
  const tables: Record<string, Row[]> = {
    accounts: [],
    sessions: [],
    reset_tokens: [],
    verification_tokens: [],
    login_throttle: [],
    auth_config: [],
    auth_config_proposals: [],
    ...seed,
  };
  const t = (name: string): Row[] => {
    const rows = tables[name];
    if (!rows) throw new Error(`undeclared table ${name}`);
    return rows;
  };
  const state = {
    captchaCalls: 0,
    sessionCleared: false,
    sessionSet: 0,
    mails: [] as BlockMailSent[],
    collected: [] as string[],
  };
  const matches = (r: Row, filter: Record<string, unknown>): boolean =>
    Object.entries(filter).every(([k, v]) => RESERVED.has(k) || (r[k] ?? null) === v) &&
    Object.entries((filter.anyOf ?? {}) as Record<string, unknown[]>).every(([k, vs]) =>
      vs.includes(r[k]),
    ) &&
    (typeof filter.before !== "string" || String(r.created_at) < filter.before);
  const store = {
    insert: async (table: string, data: Record<string, unknown>) => {
      // A database round trip: concurrent callers interleave here.
      await Promise.resolve();
      for (const [t2, col] of UNIQUE) {
        if (table === t2 && data[col] != null && t(table).some((r) => r[col] === data[col])) {
          throw new Error(`duplicate key value violates unique constraint (${table}.${col})`);
        }
      }
      nextId += 1;
      const id = `00000000-0000-4000-8000-${String(nextId).padStart(12, "0")}`;
      t(table).push({
        id,
        created_at: new Date(Date.now() + nextId).toISOString(),
        environment: "live",
        ...data,
      });
      return { id };
    },
    list: async (table: string, filter: Record<string, unknown> = {}) => {
      await Promise.resolve();
      const limit = Math.min(Number(filter.limit ?? 100), 1000);
      let rows = t(table).filter((r) => matches(r, filter));
      if (typeof filter.orderBy === "string") {
        const col = filter.orderBy;
        const dir = filter.orderDir === "desc" ? -1 : 1;
        rows = [...rows].sort((a, b) => dir * String(a[col]).localeCompare(String(b[col])));
      }
      return rows.slice(0, limit);
    },
    readByKeys: async (table: string, column: string, values: readonly unknown[]) => {
      await Promise.resolve();
      return t(table).filter((r) => values.includes(r[column]));
    },
    update: async (table: string, id: string, patch: Record<string, unknown>) => {
      const row = t(table).find((r) => r.id === id);
      if (row) Object.assign(row, patch);
    },
    delete: async (table: string, id: string) => {
      tables[table] = t(table).filter((r) => r.id !== id);
    },
    compareAndSwap: async (
      table: string,
      id: string,
      expected: Record<string, unknown>,
      patch: Record<string, unknown>,
    ) => {
      // A real database round trip: let concurrent callers interleave.
      await Promise.resolve();
      const row = t(table).find((r) => r.id === id);
      if (!row) return false;
      if (!Object.entries(expected).every(([k, v]) => (row[k] ?? null) === v)) return false;
      Object.assign(row, patch);
      return true;
    },
  };
  const visitorCtx = {
    invocation: { origin: "visitor", actorId: "00000000-0000-0000-0000-00000000ffff" },
    captcha: {
      requireProof: async () => {
        state.captchaCalls += 1;
        return true;
      },
    },
    visitor: {
      sessionToken: null as string | null,
      setSession: (s: unknown) => {
        if (s === null) state.sessionCleared = true;
        else state.sessionSet += 1;
      },
    },
    email: {
      send: async () => {
        throw new Error("a visitor call names its mails; the mail hook sends them");
      },
    },
    query: store,
    // The released auth_config, as the gateway's published reader answers it.
    adminQuery: { list: store.list },
  } as unknown as PluginContextTier1 & { visitor: { sessionToken: string | null } };
  mailsOf.set(visitorCtx, state.mails);
  const adminCtx = {
    invocation: { origin: "owner-panel", actorId: "00000000-0000-4000-8000-00000000a001" },
    adminQuery: indexCheckedQuery(manifestFromDefinition(plugin), "tables", {
      ...store,
      collectNow: async (table: string) => {
        state.collected.push(table);
        return { collected: 0 };
      },
    }),
  } as unknown as PluginContextTier1;
  return { ctx: visitorCtx, adminCtx, tables, state };
}

/**
 * Run an operation as the host would: a public one through its
 * declaration (core's format-2 visitor-auth block, #1340) as a visitor
 * call whose mails the world records, an admin one through the plugin's
 * code with the admin's handle.
 */
export async function run(
  w: ReturnType<typeof world>,
  op: string,
  args: unknown,
): Promise<unknown> {
  const declared = publicOperationOf(plugin.publicOperations, op);
  if (declared)
    return runDeclaredPublicOperation(
      declared,
      w.ctx,
      args,
      VISITOR_WRITE.pluginId,
      VISITOR_WRITE,
      plugin.tables,
    );
  const fn = plugin.operations[op];
  if (!fn) throw new Error(`operation ${op} missing`);
  return fn(w.adminCtx, args);
}

export async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The default config row (signup open, 8-char minimum). */
export const OPEN_CONFIG: Row = {
  id: "c1",
  signup_open: true,
  password_min_length: 8,
  updated_at: null,
};
