// SPDX-License-Identifier: MPL-2.0

/**
 * #1836 against a real Postgres: an install set its transport to SMTP, the
 * Owner approved it, and every send failed with "not yet implemented".
 *
 *  - SMTP settings are checked when saved (`email_config.set`) and when
 *    proposed (`email_config.propose_set`): incomplete or contradictory ones
 *    are refused with the field named, never stored;
 *  - complete settings send: `email_config.send_test` delivers through an
 *    in-process SMTP server with the stored login;
 *  - the AI proposes without the password; `execute_proposal` applies only
 *    with the password the approval form asks for, and without it leaves the
 *    proposal pending with the place to approve it;
 *  - SES is refused on every write path, with SES's SMTP interface named.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import {
  type FakeSmtpServer,
  startFakeSmtp,
} from "../../../plugin-host/src/mail/transports/_fake-smtp-server.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYSTEM: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "email-smtp-1836",
};
const AI: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "ai",
  requestId: "email-smtp-1836-ai",
};
const LOGIN = { user: "web@site.test", pass: "Pa55-smtp-1836" };
const FROM = "Site <noreply@site.test>";

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let fake: FakeSmtpServer | null = null;

interface StoredConfig {
  transport: string;
  fromAddress: string;
  config: Record<string, unknown>;
}

async function op<T>(ctx: ExecutionContext, name: string, input: unknown) {
  const r = await execute(registry, adapter, ctx, name, input);
  return r as { ok: true; value: T } | { ok: false; error: { kind: string; message?: string } };
}

function errorText(r: { ok: boolean }): string {
  return r.ok ? "" : String((r as { error: { message?: string } }).error.message);
}

async function stored(ctx: ExecutionContext = SYSTEM): Promise<StoredConfig> {
  const r = await op<{ config: StoredConfig }>(ctx, "email_config.get", {});
  if (!r.ok) throw new Error(`email_config.get: ${JSON.stringify(r.error)}`);
  return r.value.config;
}

async function pendingIds(): Promise<string[]> {
  const r = await op<{ proposals: { id: string }[] }>(SYSTEM, "email_config.list_pending", {});
  if (!r.ok) throw new Error(`list_pending: ${JSON.stringify(r.error)}`);
  return r.value.proposals.map((p) => p.id);
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  const none = await op(SYSTEM, "email_config.set", {
    transport: "none",
    fromAddress: "",
    config: {},
  });
  expect(errorText(none)).toBe("");
});

afterEach(async () => {
  await fake?.close();
  fake = null;
});

afterAll(async () => {
  await op(SYSTEM, "email_config.set", { transport: "none", fromAddress: "", config: {} });
  await adapter.close();
});

describe("#1836 — SES is refused on every write path", () => {
  it("names SES's SMTP interface instead of saving or queueing it", async () => {
    const before = await pendingIds();
    const set = await op(SYSTEM, "email_config.set", {
      transport: "ses",
      fromAddress: FROM,
      config: { region: "eu-west-1" },
    });
    expect(errorText(set)).toContain("SES's SMTP interface");
    const proposed = await op(AI, "email_config.propose_set", {
      transport: "ses",
      fromAddress: FROM,
      config: { region: "eu-west-1" },
    });
    expect(errorText(proposed)).toContain("SES's SMTP interface");
    expect(await pendingIds()).toEqual(before);
    expect((await stored()).transport).toBe("none");
  });
});

describe("#1836 — email_config.set checks SMTP settings when they are saved", () => {
  it.each([
    [
      "a login without its password",
      { host: "smtp.site.test", port: 465, secure: true, auth: { user: LOGIN.user } },
      "auth.pass: the password is missing",
    ],
    [
      "TLS port without secure",
      { host: "smtp.site.test", port: 465, secure: false, auth: LOGIN },
      "secure to true",
    ],
    [
      "the login at the top level",
      { host: "smtp.site.test", port: 587, secure: false, ...LOGIN },
      "auth: { user, pass }",
    ],
    ["no host", { port: 587, secure: false, auth: LOGIN }, "host:"],
  ])("refuses %s and keeps the stored transport", async (_label, config, expected) => {
    const r = await op(SYSTEM, "email_config.set", {
      transport: "smtp",
      fromAddress: FROM,
      config,
    });
    expect(errorText(r)).toContain("the SMTP settings cannot be used");
    expect(errorText(r)).toContain(expected);
    expect((await stored()).transport).toBe("none");
  });

  it("saves complete settings, hides the password from the AI and sends the test through them", async () => {
    fake = await startFakeSmtp({ login: LOGIN });
    const config = { host: "127.0.0.1", port: fake.port, secure: false, auth: LOGIN };
    const set = await op(SYSTEM, "email_config.set", {
      transport: "smtp",
      fromAddress: FROM,
      config,
    });
    expect(errorText(set)).toBe("");

    const forAi = await stored(AI);
    expect(forAi.transport).toBe("smtp");
    expect(forAi.config.auth).toEqual({ user: LOGIN.user, pass: "[redacted]" });
    expect(JSON.stringify(forAi)).not.toContain(LOGIN.pass);

    const sent = await op<{ messageId: string; transport: string }>(
      SYSTEM,
      "email_config.send_test",
      { to: "owner@site.test" },
    );
    expect(errorText(sent)).toBe("");
    if (!sent.ok) return;
    expect(sent.value.transport).toBe("smtp");
    const session = fake.sessions[0];
    expect(session?.auth).toMatchObject({ user: LOGIN.user, pass: LOGIN.pass });
    expect(session?.mailFrom).toBe("noreply@site.test");
    expect(session?.rcptTo).toEqual(["owner@site.test"]);
    expect(session?.data).toContain("Subject: Caelo email transport test");
    expect(session?.data).toContain(`Message-ID: ${sent.value.messageId}`);
  });

  it("reports a refused login from the test send without the password", async () => {
    fake = await startFakeSmtp({ login: { user: LOGIN.user, pass: "the-real-one" } });
    const config = { host: "127.0.0.1", port: fake.port, secure: false, auth: LOGIN };
    expect(
      errorText(
        await op(SYSTEM, "email_config.set", { transport: "smtp", fromAddress: FROM, config }),
      ),
    ).toBe("");
    const sent = await op(SYSTEM, "email_config.send_test", { to: "owner@site.test" });
    expect(errorText(sent)).toContain("did not accept the login");
    expect(errorText(sent)).not.toContain(LOGIN.pass);
  });
});

describe("#1836 — the proposal path", () => {
  it("refuses a proposal that carries the password or cannot send", async () => {
    const base = { host: "smtp.site.test", port: 465, secure: true };
    for (const [config, expected] of [
      [{ ...base, auth: LOGIN }, "secret material"],
      [{ ...base, pass: LOGIN.pass, user: LOGIN.user }, "secret material"],
      [{ ...base, user: LOGIN.user }, "auth: { user, pass }"],
      [{ host: "smtp.site.test", port: 465, auth: { user: LOGIN.user } }, "secure:"],
    ] as const) {
      const r = await op(AI, "email_config.propose_set", {
        transport: "smtp",
        fromAddress: FROM,
        config,
      });
      expect(errorText(r)).toContain(expected);
    }
  });

  it("applies only with the password the approval form asks for", async () => {
    const proposed = await op<{ proposalId: string; requiresSecrets: string[] }>(
      AI,
      "email_config.propose_set",
      {
        transport: "smtp",
        fromAddress: FROM,
        config: { host: "smtp.site.test", port: 465, secure: true, auth: { user: LOGIN.user } },
      },
    );
    expect(errorText(proposed)).toBe("");
    if (!proposed.ok) return;
    const { proposalId, requiresSecrets } = proposed.value;
    expect(requiresSecrets).toEqual(["smtpPassword"]);

    // The in-chat Approve sends no secret: refused, and still pending.
    const bare = await op(SYSTEM, "email_config.execute_proposal", { proposalId });
    expect(errorText(bare)).toContain("SMTP password");
    expect(errorText(bare)).toContain("/settings/email/pending");
    expect(await pendingIds()).toContain(proposalId);

    const applied = await op(SYSTEM, "email_config.execute_proposal", {
      proposalId,
      smtpPassword: LOGIN.pass,
    });
    expect(errorText(applied)).toBe("");
    expect(await pendingIds()).not.toContain(proposalId);
    const cfg = await stored();
    expect(cfg.transport).toBe("smtp");
    expect(cfg.config).toEqual({
      host: "smtp.site.test",
      port: 465,
      secure: true,
      auth: { user: LOGIN.user, pass: LOGIN.pass },
    });
  });
});
