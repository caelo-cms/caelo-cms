// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the Owner's side of the visitor accounts: the Accounts
 * panel lists them after collecting what is still outside, by
 * environment and page by page, and blocks, unblocks and deletes them.
 * In-memory store (test-world.ts); the collect, the publish and the
 * gateway are covered by `auth-plugin-tables.integration.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import { manifestFromDefinition, pluginManifest } from "@caelo-cms/plugin-sdk";
import plugin from "./index.js";
import { OPEN_CONFIG, type Row, run, sha256Hex, world } from "./test-world.js";

const PASSWORD = "correct horse battery";

async function account(id: string, email: string, extra: Partial<Row> = {}): Promise<Row> {
  return {
    id,
    email,
    email_hash: await sha256Hex(email),
    password_hash: "h",
    confirmed_at: null,
    blocked: null,
    environment: "live",
    created_at: "2026-12-01T10:00:00.000Z",
    ...extra,
  };
}

interface Listed {
  accounts: { id: string; email: string; status: string; environment: string }[];
  hasMore: boolean;
}

describe("the Accounts panel", () => {
  it("collects every account still outside before it lists them, newest first", async () => {
    const w = world({
      accounts: [
        await account("00000000-0000-4000-8000-00000000000a", "old@example.com", {
          confirmed_at: "2026-12-01T10:05:00.000Z",
        }),
        await account("00000000-0000-4000-8000-00000000000b", "new@example.com", {
          created_at: "2026-12-02T10:00:00.000Z",
          blocked: true,
        }),
        await account("00000000-0000-4000-8000-00000000000c", "test@example.com", {
          environment: "staging",
          created_at: "2026-12-01T12:00:00.000Z",
        }),
      ],
    });
    const listed = (await run(w, "list_accounts", {})) as Listed;
    expect(w.state.collected).toEqual(["accounts"]);
    expect(listed.accounts.map((a) => [a.email, a.status, a.environment])).toEqual([
      ["new@example.com", "blocked", "live"],
      ["test@example.com", "unconfirmed", "staging"],
      ["old@example.com", "confirmed", "live"],
    ]);
    const live = (await run(w, "list_accounts", { environment: "live" })) as Listed;
    expect(live.accounts.map((a) => a.email)).toEqual(["new@example.com", "old@example.com"]);
  });

  it("pages by sign-up time", async () => {
    const rows: Row[] = [];
    for (let i = 0; i < 5; i++)
      rows.push(
        await account(`00000000-0000-4000-8000-00000000001${i}`, `v${i}@example.com`, {
          created_at: `2026-12-0${i + 1}T10:00:00.000Z`,
        }),
      );
    const w = world({ accounts: rows });
    const first = (await run(w, "list_accounts", { limit: 2 })) as Listed;
    expect(first.accounts.map((a) => a.email)).toEqual(["v4@example.com", "v3@example.com"]);
    expect(first.hasMore).toBe(true);
    const second = (await run(w, "list_accounts", {
      limit: 2,
      before: "2026-12-04T10:00:00.000Z",
    })) as Listed;
    expect(second.accounts.map((a) => a.email)).toEqual(["v2@example.com", "v1@example.com"]);
    const last = (await run(w, "list_accounts", {
      limit: 2,
      before: "2026-12-02T10:00:00.000Z",
    })) as Listed;
    expect(last).toMatchObject({ hasMore: false });
    expect(last.accounts.map((a) => a.email)).toEqual(["v0@example.com"]);
  });

  it("deletes an account with its sessions and open links, and nobody else's", async () => {
    const w = world({ auth_config: [OPEN_CONFIG] });
    await run(w, "signup", { email: "gone@example.com", password: PASSWORD });
    await run(w, "signup", { email: "stays@example.com", password: PASSWORD });
    const gone = w.tables.accounts?.find((a) => a.email === "gone@example.com");
    if (!gone) throw new Error("no account");
    await run(w, "request_password_reset", { email: "gone@example.com" });
    w.tables.sessions?.push({ id: "s-gone", account_id: gone.id, token_hash: "x" });
    expect(await run(w, "delete_account", { accountId: gone.id })).toEqual({
      email: "gone@example.com",
      deleted: true,
    });
    expect(w.tables.accounts?.map((a) => a.email)).toEqual(["stays@example.com"]);
    for (const table of ["sessions", "reset_tokens", "verification_tokens"])
      expect(w.tables[table]?.filter((r) => r.account_id === gone.id)).toEqual([]);
    expect(w.tables.verification_tokens).toHaveLength(1);
    // Rows still outside are collected first, so none outlives its account.
    expect(w.state.collected).toEqual(["sessions", "reset_tokens", "verification_tokens"]);
  });

  it("refuses an unknown account with the next step, and a malformed id", async () => {
    const w = world();
    await expect(
      run(w, "block_account", { accountId: "00000000-0000-4000-8000-0000000000ff" }),
    ).rejects.toThrow(/no account .* list the accounts again/);
    await expect(run(w, "delete_account", { accountId: "x" })).rejects.toThrow(/invalid input/);
  });

  it("collects the login throttle before it lifts a lockout", async () => {
    const w = world();
    await run(w, "unlock_login", { email: "a@example.com" });
    expect(w.state.collected).toEqual(["login_throttle"]);
  });

  it("declares a valid panel whose row actions are the plugin's operations", () => {
    const manifest = pluginManifest.parse(manifestFromDefinition(plugin));
    const panel = manifest.adminPanels?.find((p) => p.slug === "accounts");
    expect(panel?.title).toBe("Accounts");
    const table = panel?.sections.find((s) => s.kind === "table");
    expect(table && "environments" in table ? table.environments : null).toEqual({
      arg: "environment",
    });
  });
});
