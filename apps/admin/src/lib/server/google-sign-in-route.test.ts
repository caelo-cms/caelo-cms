// SPDX-License-Identifier: MPL-2.0

/**
 * #1827 — the HTTP boundary of POST /api/internal/google-sign-in, the
 * terminal's way to Settings → Google sign-in: it refuses before reading the
 * body unless the internal token is valid for exactly
 * `security.google_sign_in`, refuses a body that is not the CLI's, checks a
 * client against Google without storing it, and never answers with the
 * client secret. Run with the E2E stand-in for Google (google-iap.ts), so no
 * path here reaches Google Cloud or the database. Storing a client (`set`)
 * needs the database: admin-core's operator-oauth integration test covers
 * the same call with a system actor and a named source.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { POST } from "../../routes/api/internal/google-sign-in/+server.js";
import { INTERNAL_TOKEN_HEADER, signInternalToken } from "./internal-jwt.js";

const SCOPE = "security.google_sign_in";
const CLIENT = "123456789012-abc123def456.apps.googleusercontent.com";
const NO_IAP_URI = "123456789012-noiap123.apps.googleusercontent.com";
const SECRET = "GOCSPX-e2e-not-a-real-secret";
const ENV = {
  CAELO_INTERNAL_SECRET: "google-sign-in-route-test-secret-0123456789",
  NODE_ENV: "test",
};
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const [name, value] of Object.entries({ ...ENV, CAELO_E2E_GOOGLE_IAP: undefined })) {
    saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** Run `fn` as on a Google IAP install (the E2E stand-in), then as before. */
async function onGoogleInstall<T>(fn: () => Promise<T>): Promise<T> {
  process.env.CAELO_E2E_GOOGLE_IAP = "1";
  try {
    return await fn();
  } finally {
    delete process.env.CAELO_E2E_GOOGLE_IAP;
  }
}

async function token(scope = SCOPE): Promise<Record<string, string>> {
  const iat = Date.now();
  return { [INTERNAL_TOKEN_HEADER]: await signInternalToken({ iat, exp: iat + 60_000, scope }) };
}

/** Call the handler the way SvelteKit does; anything thrown fails the test (#1563). */
async function post(headers: Record<string, string>, body: unknown): Promise<Response> {
  const request = new Request("http://admin.test/api/internal/google-sign-in", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return POST({ request } as unknown as Parameters<typeof POST>[0]);
}

const client = { clientId: CLIENT, clientSecret: SECRET, consentConfirmed: true };

describe("POST /api/internal/google-sign-in", () => {
  it("answers 401 without an internal token, or with one of another scope", async () => {
    const none = await post({}, { action: "describe" });
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({ ok: false, error: "missing-bearer" });
    const other = await post(await token("auth.owner_reset"), { action: "describe" });
    expect(other.status).toBe(401);
    expect(await other.json()).toEqual({ ok: false, error: "scope-mismatch" });
  });

  it("answers 400 for a body that is not the CLI's request", async () => {
    const auth = await token();
    const bad: unknown[] = [
      "not json",
      {},
      { action: "remove" },
      { action: "describe", extra: true },
      { action: "check", clientId: CLIENT },
      { action: "check", ...client, reLoginConfirmed: true },
      { action: "set", ...client, requestedBy: "operator@example.com" },
      { action: "set", ...client, reLoginConfirmed: false, requestedBy: "operator@example.com" },
      { action: "set", ...client, reLoginConfirmed: true },
      { action: "set", ...client, reLoginConfirmed: true, requestedBy: "op\nerator@example.com" },
      { action: "set", ...client, reLoginConfirmed: true, requestedBy: "<script>@example.com" },
    ];
    for (const body of bad) {
      const res = await post(auth, body);
      expect({ body, status: res.status }).toEqual({ body, status: 400 });
      expect(((await res.json()) as { ok: boolean }).ok).toBe(false);
    }
  });

  it("says an install without Google IAP has no use for it, and refuses to store there", async () => {
    const auth = await token();
    const described = await post(auth, { action: "describe" });
    expect(described.status).toBe(200);
    const answer = (await described.json()) as { ok: boolean; availability: { status: string } };
    expect(answer.ok).toBe(true);
    expect(answer.availability.status).toBe("not-available");
    for (const action of ["check", "set"] as const) {
      const res = await post(auth, {
        action,
        ...client,
        ...(action === "set"
          ? { reLoginConfirmed: true, requestedBy: "operator@example.com" }
          : {}),
      });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toContain("Google IAP");
    }
  });

  it("refuses a malformed client before asking Google, naming the field and not the value", async () => {
    const auth = await token();
    const res = await onGoogleInstall(() =>
      post(auth, {
        action: "check",
        clientId: "my-client",
        clientSecret: "short",
        consentConfirmed: true,
      }),
    );
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as { error: string };
    expect(error).toContain("clientId");
    expect(error).toContain("clientSecret");
    expect(error).not.toContain("short");
  });

  it("checks a client against Google and stores nothing", async () => {
    const auth = await token();
    const passed = await onGoogleInstall(() => post(auth, { action: "check", ...client }));
    expect(passed.status).toBe(200);
    const good = (await passed.json()) as {
      ok: boolean;
      passed: boolean;
      checks: { id: string; ok: boolean }[];
    };
    expect(good.ok).toBe(true);
    expect(good.passed).toBe(true);
    expect(good.checks.map((c) => c.id)).toContain("redirect-uri-iap");
    expect(JSON.stringify(good)).not.toContain(SECRET);

    const refused = await onGoogleInstall(() =>
      post(auth, { action: "check", ...client, clientId: NO_IAP_URI }),
    );
    const bad = (await refused.json()) as {
      passed: boolean;
      error: string;
      checks: { id: string; ok: boolean }[];
    };
    expect(bad.passed).toBe(false);
    expect(bad.checks.find((c) => c.id === "redirect-uri-iap")?.ok).toBe(false);
    expect(bad.error).toContain("Nothing was stored");
  });
});
