// SPDX-License-Identifier: MPL-2.0

/**
 * #1830 — a claim never takes more rows than its limit, whatever plan
 * Postgres picks.
 *
 * Every claim that takes up to n rows runs here through the Query API under
 * the plan that broke the statements they were first written as
 * (`underRescanPlan`). `mail_outbox.claim` did this in CI: it leased 205
 * rows with a limit of 200, and the drain failed on the 200 mails
 * `public_mail_deliveries.reserve_many` accepts.
 *
 * Claims that take one row through `id = (SELECT … LIMIT 1 FOR UPDATE …)`
 * are not here: Postgres runs such a subquery once under every plan
 * (docs/dev/claim-queries.md).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { MAIL_OUTBOX_CLAIM_MAX, MAIL_OUTBOX_EXPIRE_MAX } from "../ops/mail_outbox.js";
import { registerAdminOps } from "../register.js";
import { rawSystemSql } from "./_raw-system-sql.js";
import { underRescanPlan } from "./_rescan-plan.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "t1830",
};
const PLUGIN_ID = "18300000-0000-4000-8000-000000000001";
/** Rows left over when a claim takes exactly its limit. */
const EXTRA = 5;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;

/** Runs one claim under the rescan plan and returns its value. */
async function claim<T>(
  database: "cms_admin" | "cms_public",
  name: string,
  input: unknown,
): Promise<T> {
  const result = await underRescanPlan(adapter, database, SYSTEM, () =>
    execute(registry, adapter, SYSTEM, name, input),
  );
  if (!result.ok) throw new Error(`${name}: ${JSON.stringify(result.error)}`);
  return result.value as T;
}

async function count(url: string | undefined, query: (tx: Bun.SQL) => Promise<{ n: number }[]>) {
  const rows = await rawSystemSql(query, url);
  return rows[0]?.n;
}

async function clean(): Promise<void> {
  await rawSystemSql(
    (tx) => tx`DELETE FROM mail_outbox WHERE plugin_id = ${PLUGIN_ID}::uuid`,
    PUBLIC_URL,
  );
  await rawSystemSql(async (tx) => {
    await tx`DELETE FROM ai_bug_reports WHERE title LIKE 't1830 %'`;
    await tx`DELETE FROM platform_update_notifications WHERE dedupe_key LIKE 't1830:%'`;
  });
}

beforeAll(() => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
});

beforeEach(clean);

afterAll(async () => {
  await clean();
  await adapter.close();
});

describe("a claim takes at most its limit under a plan that runs its row pick again per row", () => {
  it("mail_outbox.claim leases at most the mails one drain may reserve", async () => {
    await rawSystemSql(
      (tx) => tx`
        INSERT INTO mail_outbox (plugin_id, template, recipient)
        SELECT ${PLUGIN_ID}::uuid, 'plain_note', 'r' || g || '@t1830.test'
          FROM generate_series(1, ${MAIL_OUTBOX_CLAIM_MAX + EXTRA}) AS g`,
      PUBLIC_URL,
    );
    const claimed = await claim<{ rows: unknown[] }>("cms_public", "mail_outbox.claim", {
      limit: MAIL_OUTBOX_CLAIM_MAX,
      ttlMinutes: 60,
    });
    expect(claimed.rows).toHaveLength(MAIL_OUTBOX_CLAIM_MAX);
    const waiting = await count(
      PUBLIC_URL,
      (tx) => tx`
        SELECT count(*)::int AS n FROM mail_outbox
         WHERE plugin_id = ${PLUGIN_ID}::uuid AND claimed_until IS NULL`,
    );
    expect(waiting).toBe(EXTRA);
  });

  it("mail_outbox.claim deletes at most its batch of expired mails", async () => {
    await rawSystemSql(
      (tx) => tx`
        INSERT INTO mail_outbox (plugin_id, template, recipient, created_at)
        SELECT ${PLUGIN_ID}::uuid, 'plain_note', 'r' || g || '@t1830.test', now() - interval '2 hours'
          FROM generate_series(1, ${MAIL_OUTBOX_EXPIRE_MAX + EXTRA}) AS g`,
      PUBLIC_URL,
    );
    const peek = await claim<{ expired: number }>("cms_public", "mail_outbox.claim", {
      limit: 0,
      ttlMinutes: 60,
    });
    expect(peek.expired).toBe(MAIL_OUTBOX_EXPIRE_MAX);
    const left = await count(
      PUBLIC_URL,
      (tx) => tx`
        SELECT count(*)::int AS n FROM mail_outbox WHERE plugin_id = ${PLUGIN_ID}::uuid`,
    );
    expect(left).toBe(EXTRA);
  });

  it("bug_forwarding.claim_due takes at most its limit of queued reports", async () => {
    const limit = 5;
    await rawSystemSql(
      (tx) => tx`
        INSERT INTO ai_bug_reports (actor_id, title, what_happened, expected, forwarding_state)
        SELECT ${SYSTEM.actorId}::uuid, 't1830 report ' || g, 'It failed.', 'It works.', 'queued'
          FROM generate_series(1, ${limit + EXTRA}) AS g`,
    );
    const claimed = await claim<{ reports: unknown[] }>("cms_admin", "bug_forwarding.claim_due", {
      limit,
    });
    expect(claimed.reports).toHaveLength(limit);
    const attempted = await count(
      undefined,
      (tx) => tx`
        SELECT count(*)::int AS n FROM ai_bug_reports
         WHERE title LIKE 't1830 %' AND forward_attempts > 0`,
    );
    expect(attempted).toBe(limit);
  });

  it("platform_updates.notification_claim takes at most its limit of emails", async () => {
    const limit = 5;
    await rawSystemSql(
      (tx) => tx`
        INSERT INTO platform_update_notifications (kind, target_version, dedupe_key, subject, body)
        SELECT 'available', '9.9.' || g, 't1830:' || g, 'Update ' || g, 'A release is out.'
          FROM generate_series(1, ${limit + EXTRA}) AS g`,
    );
    const claimed = await claim<{ notifications: unknown[] }>(
      "cms_admin",
      "platform_updates.notification_claim",
      { limit },
    );
    expect(claimed.notifications).toHaveLength(limit);
    const sending = await count(
      undefined,
      (tx) => tx`
        SELECT count(*)::int AS n FROM platform_update_notifications
         WHERE dedupe_key LIKE 't1830:%' AND delivery_status = 'sending'`,
    );
    expect(sending).toBe(limit);
  });
});
