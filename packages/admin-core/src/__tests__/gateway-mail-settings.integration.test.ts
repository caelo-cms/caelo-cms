// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part C — how the gateways send the mails visitors trigger,
 * against Postgres:
 *
 * - `gateway_mail.set` is a human's: the AI is refused and proposes
 *   through the owner-settings gate, which only someone with
 *   `settings.write` can approve;
 * - the settings reach each gateway's database with the next publish;
 * - a stored SMTP login keeps its server;
 * - a pasted key goes to the environment's secret and only its kind is
 *   recorded; removing it leaves `{}`;
 * - `gateway_mail.health` reads the live gateway's ledger.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import {
  gatewayMailKeyStore,
  removeGatewayMailKey,
  storeGatewayMailKey,
} from "../email/gateway-mail-key.js";
import { publishProjectionOnce, stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_DATABASE_URL;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_ADMIN_URL || !PUBLIC_URL || !STAGING_URL)
  throw new Error("DB URLs required");

const OWNER: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-0000000018e1",
  actorKind: "human",
  requestId: "t1896-gm-owner",
};
const EDITOR: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-0000000018e2",
  actorKind: "human",
  requestId: "t1896-gm-editor",
};
const AI: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-0000000018e3",
  actorKind: "ai",
  requestId: "t1896-gm-ai",
};

let adapter: DatabaseAdapter;
let staging: DatabaseAdapter;
let registry: OperationRegistry;
let dir = "";

async function onDb<T>(url: string, fn: (tx: SQL) => Promise<T>, kind = "system"): Promise<T> {
  const client = new SQL(url);
  try {
    return (await client.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL caelo.actor_kind = '${kind}'`);
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await client.end();
  }
}
const admin = <T>(fn: (tx: SQL) => Promise<T>) => onDb(ADMIN_URL as string, fn);

function ok<T>(r: { ok: boolean }): T {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return (r as unknown as { value: T }).value;
}
function message(r: { ok: boolean }): string {
  return r.ok ? "" : JSON.stringify((r as unknown as { error: unknown }).error);
}

interface Env {
  fromAddress: string | null;
  sitePerHour: number;
  teamPerHour: number;
  smtp: unknown;
  key: { transport: string | null };
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  staging = stagingPublicAdapter(STAGING_URL);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  dir = mkdtempSync(join(tmpdir(), "caelo-gateway-mail-"));
  await admin(async (tx) => {
    for (const [ctx, role] of [
      [OWNER, "owner"],
      [EDITOR, "editor"],
    ] as const) {
      await tx`INSERT INTO actors (id, kind, display_name) VALUES (${ctx.actorId}::uuid, 'human', ${`t1896-${role}`}) ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO users (id, email, password_hash) VALUES (${ctx.actorId}::uuid, ${`${role}@t1896.test`}, 'test-only') ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO user_roles (user_id, role_id) SELECT ${ctx.actorId}::uuid, id FROM roles WHERE name = ${role} ON CONFLICT DO NOTHING`;
    }
    await tx`INSERT INTO actors (id, kind, display_name) VALUES (${AI.actorId}::uuid, 'ai', 't1896-ai') ON CONFLICT DO NOTHING`;
  });
});

afterAll(async () => {
  await admin(async (tx) => {
    await tx`DELETE FROM owner_settings_pending_actions WHERE proposed_by = ${AI.actorId}::uuid`;
    // Back to the defaults migration 1180 seeds.
    await tx`UPDATE gateway_mail_config SET from_address = NULL, from_name = NULL, smtp_host = NULL,
             smtp_port = NULL, smtp_secure = NULL, key_transport = NULL, key_set_at = NULL,
             per_recipient_per_day = 5, team_per_hour = 30,
             site_per_hour = CASE environment WHEN 'live' THEN 200 ELSE 50 END`;
  });
  rmSync(dir, { recursive: true, force: true });
  await adapter.close();
  await staging.close();
});

describe("gateway mail settings (#1896)", () => {
  it("a human sets them, and each gateway's database gets its own with the next publish", async () => {
    const refused = await execute(registry, adapter, AI, "gateway_mail.set", {
      environment: "live",
      sitePerHour: 500,
    });
    expect(refused.ok).toBe(false);

    ok(
      await execute(registry, adapter, OWNER, "gateway_mail.set", {
        environment: "live",
        fromAddress: "mail@send.acme.test",
        fromName: "Acme",
        teamPerHour: 30,
      }),
    );
    ok(
      await execute(registry, adapter, OWNER, "gateway_mail.set", {
        environment: "staging",
        fromAddress: "staging@send.acme.test",
        fromName: "Acme staging",
      }),
    );
    const got = ok<{ live: Env; staging: Env }>(
      await execute(registry, adapter, AI, "gateway_mail.get", {}),
    );
    expect(got.live.fromAddress).toBe("mail@send.acme.test");
    expect(got.live.teamPerHour).toBe(30);

    await publishProjectionOnce(adapter, staging, { declarations: new Map() });
    const from = async (url: string) =>
      (
        (await onDb(url, (tx) => tx`SELECT mail_from FROM published_gateway_settings`)) as {
          mail_from: string;
        }[]
      )[0]?.mail_from;
    expect(await from(PUBLIC_ADMIN_URL as string)).toBe('"Acme" <mail@send.acme.test>');
    expect(await from(STAGING_URL as string)).toBe('"Acme staging" <staging@send.acme.test>');
  });

  it("the AI proposes; only someone with settings.write approves", async () => {
    const proposed = ok<{ proposalId: string }>(
      await execute(registry, adapter, AI, "owner_settings.propose_set_gateway_mail", {
        environment: "live",
        sitePerHour: 250,
      }),
    );
    const byAi = await execute(registry, adapter, AI, "owner_settings.execute_proposal", {
      proposalId: proposed.proposalId,
    });
    expect(byAi.ok).toBe(false);
    const byEditor = await execute(registry, adapter, EDITOR, "owner_settings.execute_proposal", {
      proposalId: proposed.proposalId,
    });
    expect(message(byEditor)).toContain("settings.write");
    ok(
      await execute(registry, adapter, OWNER, "owner_settings.execute_proposal", {
        proposalId: proposed.proposalId,
      }),
    );
    const got = ok<{ live: Env }>(await execute(registry, adapter, OWNER, "gateway_mail.get", {}));
    expect(got.live.sitePerHour).toBe(250);
  });

  it("stores a pasted key in the environment's secret and records only its kind", async () => {
    const file = join(dir, "live.json");
    writeFileSync(file, "{}");
    const store = () => gatewayMailKeyStore("live", { CAELO_GATEWAY_MAIL_KEY_FILE: file });

    const noServer = await storeGatewayMailKey(
      registry,
      adapter,
      OWNER,
      { environment: "live", transport: "smtp", user: "u", pass: "p" },
      { store },
    );
    expect(noServer.ok).toBe(false);

    const stored = await storeGatewayMailKey(
      registry,
      adapter,
      OWNER,
      { environment: "live", transport: "resend", apiKey: "re_send_only_0123456789" },
      { store },
    );
    expect(stored.ok).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      transport: "resend",
      apiKey: "re_send_only_0123456789",
    });
    const got = ok<{ live: Env }>(await execute(registry, adapter, OWNER, "gateway_mail.get", {}));
    expect(got.live.key.transport).toBe("resend");
    expect(JSON.stringify(got)).not.toContain("re_send_only");

    expect((await removeGatewayMailKey(registry, adapter, OWNER, "live", { store })).ok).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("{}");
  });

  it("keeps the SMTP server of a stored SMTP login", async () => {
    ok(
      await execute(registry, adapter, OWNER, "gateway_mail.set", {
        environment: "staging",
        smtp: { host: "smtp.acme.test", port: 587, secure: false },
      }),
    );
    ok(
      await execute(registry, adapter, OWNER, "gateway_mail.record_key", {
        environment: "staging",
        transport: "smtp",
      }),
    );
    const refused = await execute(registry, adapter, OWNER, "gateway_mail.set", {
      environment: "staging",
      smtp: null,
    });
    expect(message(refused)).toContain("needs its SMTP server");
  });

  it("reads the live gateway's ledger for the health line", async () => {
    await onDb(
      PUBLIC_URL as string,
      async (tx) => {
        const plugin = crypto.randomUUID();
        await tx`INSERT INTO gateway_mail_deliveries (plugin_id, mail, kind, outcome)
                 VALUES (${plugin}::uuid, 'notify', 'team', 'sent')`;
        await tx`INSERT INTO gateway_mail_deliveries (plugin_id, mail, kind, outcome, error)
                 VALUES (${plugin}::uuid, 'notify', 'team', 'failed', 'the provider refused the key')`;
      },
      "visitor",
    );
    const h = ok<{ last24h: Record<string, number>; recentErrors: string[] }>(
      await execute(registry, adapter, OWNER, "gateway_mail.health", {}),
    );
    expect(h.last24h.sent).toBeGreaterThanOrEqual(1);
    expect(h.last24h.failed).toBeGreaterThanOrEqual(1);
    expect(h.recentErrors).toContain("the provider refused the key");
  });
});
