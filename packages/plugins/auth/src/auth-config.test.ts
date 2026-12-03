// SPDX-License-Identifier: MPL-2.0

/**
 * #847 — the auth plugin honours its own config and fails loudly when it
 * can't: `signup` refuses while registration is closed, both password
 * surfaces enforce the configured minimum, a missing or out-of-range
 * config row is a structured error (never a silent default of 8), a
 * password reset revokes EVERY session (not just the first 1000), and
 * config writes are bounded 8..128 at the propose boundary.
 *
 * Runs the plugin's operations against an in-memory store with the same
 * filter semantics as the host (AND-combined equality, `limit` cap) —
 * the real store is exercised by the integration suite.
 */

import { describe, expect, it } from "bun:test";
import type { PluginContextTier1 } from "@caelo-cms/plugin-sdk";
import plugin from "./index.js";
import { run, sha256Hex, world } from "./test-world.js";

async function activate(ctx: PluginContextTier1): Promise<void> {
  if (!plugin.onActivate) throw new Error("auth must seed its config in onActivate");
  await plugin.onActivate(ctx);
}

describe("auth config seeding", () => {
  it("onActivate seeds the documented defaults once and is idempotent", async () => {
    const w = world();
    await activate(w.adminCtx);
    await activate(w.adminCtx);
    expect(w.tables.auth_config).toHaveLength(1);
    expect(w.tables.auth_config?.[0]).toMatchObject({ signup_open: true, password_min_length: 8 });
  });

  it("a missing config row is a loud error, not a default of 8", async () => {
    const w = world();
    // Visitors read the released row: none released names Publish live.
    await expect(
      run(w, "signup", { email: "a@example.com", password: "longenough" }),
    ).rejects.toThrow(/auth_config has no released row.*Publish live/);
    await expect(run(w, "get_auth_config", {})).rejects.toThrow(/auth_config row missing/);
    expect(w.tables.accounts).toHaveLength(0);
  });

  it("a stored minimum below 8 fails loudly instead of being clamped", async () => {
    const w = world({
      auth_config: [{ id: "c1", signup_open: true, password_min_length: 4, updated_at: null }],
    });
    await expect(
      run(w, "signup", { email: "a@example.com", password: "longenough" }),
    ).rejects.toThrow(/released auth_config is invalid/);
    await expect(run(w, "get_auth_config", {})).rejects.toThrow(/stored auth_config is invalid/);
    expect(w.tables.accounts).toHaveLength(0);
  });

  it("a stored minimum above 128 fails loudly too", async () => {
    const w = world({
      auth_config: [{ id: "c1", signup_open: true, password_min_length: 500, updated_at: null }],
    });
    await expect(run(w, "get_auth_config", {})).rejects.toThrow(/stored auth_config is invalid/);
  });
});

describe("signup honours auth_config", () => {
  it("refuses while signup_open is false", async () => {
    const w = world({
      auth_config: [{ id: "c1", signup_open: false, password_min_length: 8, updated_at: null }],
    });
    await expect(
      run(w, "signup", { email: "a@example.com", password: "longenough" }),
    ).rejects.toThrow(/registration is closed/);
    expect(w.tables.accounts).toHaveLength(0);
    expect(w.tables.sessions).toHaveLength(0);
  });

  it("enforces the configured minimum length, not the floor of 8", async () => {
    const w = world({
      auth_config: [{ id: "c1", signup_open: true, password_min_length: 12, updated_at: null }],
    });
    await expect(
      run(w, "signup", { email: "a@example.com", password: "elevenchars" }),
    ).rejects.toThrow(/password >= 12 chars/);
    expect(w.tables.accounts).toHaveLength(0);
    const ok = await run(w, "signup", { email: "a@example.com", password: "twelve-chars" });
    expect(ok).toEqual({ awaitingVerification: true });
    expect(w.tables.accounts).toHaveLength(1);
  });
});

describe("reset_password", () => {
  async function withResetToken(minLength: number, sessionCount: number) {
    const w = world({
      auth_config: [
        { id: "c1", signup_open: true, password_min_length: minLength, updated_at: null },
      ],
      accounts: [{ id: "u1", email: "a@example.com", email_hash: "h-a", password_hash: "old" }],
    });
    const token = "reset-token-0123456789";
    w.tables.reset_tokens?.push({
      id: "t1",
      created_at: new Date().toISOString(),
      account_id: "u1",
      token_hash: await sha256Hex(token),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      used_at: null,
    });
    for (let i = 0; i < sessionCount; i += 1) {
      w.tables.sessions?.push({ id: `s${i}`, account_id: "u1", token_hash: `h${i}` });
    }
    // Another visitor's session must survive.
    w.tables.sessions?.push({ id: "other", account_id: "u2", token_hash: "x" });
    return { w, token };
  }

  it("enforces the configured minimum length", async () => {
    const { w, token } = await withResetToken(16, 1);
    await expect(
      run(w, "reset_password", { token, newPassword: "fifteen-chars!!" }),
    ).rejects.toThrow(/password >= 16 chars/);
    expect(w.tables.accounts?.[0]?.password_hash).toBe("old");
  });

  it("revokes every session of the user, including past the 1000-row list cap", async () => {
    const { w, token } = await withResetToken(8, 2500);
    await run(w, "reset_password", { token, newPassword: "brand-new-password" });
    const remaining = w.tables.sessions ?? [];
    expect(remaining.filter((s) => s.account_id === "u1")).toHaveLength(0);
    expect(remaining.map((s) => s.id)).toEqual(["other"]);
    expect(w.state.sessionCleared).toBe(true);
  });
});

describe("config writes are bounded 8..128 at the boundary", () => {
  for (const op of ["propose_auth_config", "apply_auth_config"]) {
    it(`${op} rejects out-of-range or non-integer minimums before writing`, async () => {
      const w = world({
        auth_config: [{ id: "c1", signup_open: true, password_min_length: 8, updated_at: null }],
      });
      for (const passwordMinLength of [7, 129, 1000, 10.5, Number.NaN]) {
        await expect(run(w, op, { signupOpen: true, passwordMinLength })).rejects.toThrow(
          /passwordMinLength must be an integer 8\.\.128/,
        );
      }
      await expect(run(w, op, { signupOpen: "yes", passwordMinLength: 10 })).rejects.toThrow(
        /invalid input/,
      );
      expect(w.tables.auth_config_proposals).toHaveLength(0);
      expect(w.tables.auth_config?.[0]?.password_min_length).toBe(8);
    });
  }

  it("propose_auth_config queues an in-range proposal", async () => {
    const w = world();
    const r = await run(w, "propose_auth_config", {
      signupOpen: false,
      passwordMinLength: 128,
    });
    expect(r).toMatchObject({ status: "pending" });
    expect(w.tables.auth_config_proposals?.[0]).toMatchObject({
      proposed_signup_open: false,
      proposed_password_min_length: 128,
    });
  });

  it("execute_proposal refuses a queued out-of-range proposal", async () => {
    const w = world({
      auth_config: [{ id: "c1", signup_open: true, password_min_length: 8, updated_at: null }],
      auth_config_proposals: [
        {
          id: "00000000-0000-4000-8000-0000000000f1",
          proposed_signup_open: true,
          proposed_password_min_length: 200,
          status: "pending",
        },
      ],
    });
    await expect(
      run(w, "execute_proposal", { proposalId: "00000000-0000-4000-8000-0000000000f1" }),
    ).rejects.toThrow(/execute_proposal: invalid input/);
    expect(w.tables.auth_config?.[0]?.password_min_length).toBe(8);
    expect(w.tables.auth_config_proposals?.[0]?.status).toBe("pending");
  });

  it("the AI tool schema carries the same integer bounds", () => {
    const tool = plugin.tools?.find((t) => t.name === "propose_auth_config");
    if (!tool) throw new Error("propose_auth_config tool missing");
    const props = (tool.inputJsonSchema as { properties: Record<string, unknown> }).properties;
    expect(props.passwordMinLength).toEqual({ type: "integer", minimum: 8, maximum: 128 });
  });
});
