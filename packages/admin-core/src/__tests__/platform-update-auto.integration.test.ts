// SPDX-License-Identifier: MPL-2.0

/**
 * #696 Phase 5 — automatic updates against real Postgres (§6):
 *
 *   - pause / resume / policy set: Owner + password confirmation only, never
 *     the AI; saving the policy never lifts a pause;
 *   - the scheduler tick (system only): its lease (concurrent ticks make
 *     one decision), the decision written as a request exactly like a
 *     manual install (trigger auto, no requester, auto_basis), one
 *     automatic attempt per release, no install next to a running one,
 *     soak / security soak / pause / infra change / notify mode, an Owner
 *     pause whose end passed is lifted, a dead automatic run is ended and
 *     pauses, a lost upgrader start is retried;
 *   - the outbox: one email per event however often ticks run, claimed by
 *     one sender, Owners as recipients, delivery recorded (incl. "no
 *     transport configured");
 *   - runAutoUpdateTick end to end with a fake upgrader + manifest reader,
 *     and on self-hosted through the update agent (#696 Phase 4c): queued
 *     only while the agent checks in without a problem;
 *   - the AI reads the scheduler's status, never writes;
 *   - "Skip this time" (#868): Owner + password only, the skipped release
 *     is offered instead of installed, a newer one installs again.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import {
  CAELO_VERSION,
  type ExecutionContext,
  type PlatformUpdateAgentStatus,
  parseVersion,
} from "@caelo-cms/shared";
import { SQL } from "bun";
import { AUTO_UPDATE_LEASE_SECONDS, runAutoUpdateTick } from "../platform-updates/scheduler.js";
import { registerAdminOps } from "../register.js";
import { sessionHashOf } from "../security/step-up/gate.js";
import { agentUpgraderTrigger } from "../security/upgrader/agent-trigger.js";
import type { UpgraderTrigger } from "../security/upgrader/job-trigger.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const P = "pu-auto";
const OWNER_EMAIL = `${P}-owner@example.com`;
const EDITOR_EMAIL = `${P}-editor@example.com`;

// A release candidate (`0.12.38-rc.1`) parses too: never split a version on ".".
const { major: MAJ, minor: MIN, patch: PAT } = parseVersion(CAELO_VERSION);
const NEXT_PATCH = `${MAJ}.${MIN}.${PAT + 1}`;
const NEXT_MINOR = `${MAJ}.${MIN + 1}.0`;

const AI: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-000000000a1a",
  actorKind: "ai",
  requestId: `${P}-ai`,
};
const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: `${P}-sys`,
};

const FACTS = {
  security: false,
  advisories: [],
  contractMigrations: false,
  infraChange: false,
  withdrawn: [] as string[],
};
const SECURITY = { ...FACTS, security: true, advisories: ["GHSA-abcd-efgh-jkmp"] };

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let owner: ExecutionContext;
let editor: ExecutionContext;
let ownerSession: string;
let editorSession: string;

async function admin<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const db = new SQL(ADMIN_URL as string);
  try {
    let result!: T;
    await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      result = await fn(tx as unknown as SQL);
    });
    return result;
  } finally {
    await db.end();
  }
}

const run = (ctx: ExecutionContext, op: string, input: unknown) =>
  execute(registry, adapter, ctx, op, input);

async function okValue<T>(ctx: ExecutionContext, op: string, input: unknown): Promise<T> {
  const r = await run(ctx, op, input);
  if (!r.ok) throw new Error(`${op}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

function message(r: Awaited<ReturnType<typeof run>>): string {
  if (r.ok) return "(ok)";
  const e = r.error as { message?: string; kind: string };
  return e.message ?? e.kind;
}

async function createUser(email: string, roleNames: string[]): Promise<ExecutionContext> {
  const r = await okValue<{ userId: string }>(SYSTEM, "users.create", {
    email,
    password: "harbor-lantern-quill-71",
    displayName: email.split("@")[0],
    roleNames,
  });
  return { actorId: r.userId, actorKind: "human", requestId: `${P}-${email}` };
}

async function login(email: string): Promise<string> {
  const r = await okValue<{ token: string }>(SYSTEM, "auth.login", {
    email,
    password: "harbor-lantern-quill-71",
  });
  return sessionHashOf(r.token);
}

/** The real step-up op: the user re-enters their password for a policy change. */
async function stepUp(ctx: ExecutionContext, sessionHash: string) {
  await okValue(ctx, "step_up.confirm_password", {
    sessionHash,
    purpose: "update_policy",
    password: "harbor-lantern-quill-71",
  });
}

const POLICY = {
  mode: "auto",
  autoSecurity: true,
  autoPatch: true,
  autoMinor: false,
  autoConverge: false,
  channel: "stable",
  windowStart: null,
  windowEnd: null,
  windowTimezone: "UTC",
  soakHours: 24,
  securitySoakHours: 2,
};

/** Write the policy directly (the ops are tested separately). */
async function setPolicy(over: Record<string, unknown> = {}): Promise<void> {
  const p = { ...POLICY, ...over };
  await admin(
    (
      tx,
    ) => tx`UPDATE platform_update_policy SET mode = ${p.mode}, auto_security = ${p.autoSecurity},
      auto_patch = ${p.autoPatch}, auto_minor = ${p.autoMinor},
      auto_converge = ${p.autoConverge}, soak_hours = ${p.soakHours},
      security_soak_hours = ${p.securitySoakHours}, window_start = ${p.windowStart}::time,
      window_end = ${p.windowEnd}::time, window_timezone = ${p.windowTimezone} WHERE id = 1`,
  );
}

async function setLatest(version: string | null, publishedHoursAgo = 48): Promise<void> {
  await admin(
    // #1894 — the release check also read its plugins: it changes none here.
    // #1910 — no list: the newest release is the only one weighed.
    (tx) => tx`UPDATE release_check_cache SET latest_version = ${version},
      published_at = now() - make_interval(hours => ${publishedHoursAgo}),
      latest_plugins = '[]'::jsonb, recent_releases = NULL WHERE id = 1`,
  );
}

/** Let the next tick run (the lease is time-based). */
const expireLease = () =>
  admin((tx) => tx`UPDATE platform_update_scheduler SET last_run_at = NULL WHERE id = 1`);

/**
 * One tick as the scheduler runs it: `factsVersion` names the release the
 * scheduler read (default: the cached newest one; null: none), and it
 * changes no shipped plugin. `candidates` replaces the whole list (#1910).
 */
async function tick(
  facts: unknown = FACTS,
  opts: {
    factsVersion?: string | null;
    convergeAvailable?: boolean;
    candidates?: unknown[];
    intervalSeconds?: number;
  } = {},
) {
  const latest = (
    await admin((tx) => tx`SELECT latest_version FROM release_check_cache WHERE id = 1`)
  )[0] as { latest_version: string | null };
  const version = opts.factsVersion === undefined ? latest.latest_version : opts.factsVersion;
  return okValue<{
    ran: boolean;
    action: string | null;
    reason: string | null;
    requestId: string | null;
    restartRequestId: string | null;
    startRoute: string | null;
    notificationsQueued: number;
  }>(SYSTEM, "platform_updates.scheduler_tick", {
    holder: "test-instance",
    intervalSeconds: opts.intervalSeconds ?? 900,
    candidates: opts.candidates ?? (version === null ? [] : [{ version, facts, plugins: [] }]),
    upgraderAvailable: true,
    upgraderProblem: null,
    convergeAvailable: opts.convergeAvailable ?? true,
  });
}

const requests = () =>
  admin(
    (tx) => tx`SELECT id::text AS id, target_version, trigger, auto_basis, requested_by, status
                 FROM platform_update_requests ORDER BY requested_at`,
  ) as Promise<
    {
      id: string;
      target_version: string;
      trigger: string;
      auto_basis: string | null;
      requested_by: string | null;
      status: string;
    }[]
  >;

const notifications = () =>
  admin(
    (tx) => tx`SELECT kind, target_version, dedupe_key, subject, body, delivery_status,
                      delivery_detail, recipients
                 FROM platform_update_notifications ORDER BY created_at`,
  ) as Promise<
    {
      kind: string;
      target_version: string;
      dedupe_key: string;
      subject: string;
      body: string;
      delivery_status: string;
      delivery_detail: string | null;
      recipients: string[];
    }[]
  >;

async function resetState(): Promise<void> {
  await admin(async (tx) => {
    await tx`DELETE FROM platform_update_notifications`;
    await tx`DELETE FROM platform_update_requests`;
    await tx`DELETE FROM platform_update_agent`;
    await tx`UPDATE platform_update_scheduler SET lease_holder = NULL, last_run_at = NULL,
      last_version = NULL, last_action = NULL, last_reason = NULL, last_wait_until = NULL,
      skipped_version = NULL, skipped_by = NULL, skipped_at = NULL`;
    await tx`UPDATE platform_update_policy SET mode = 'notify', auto_security = false,
      auto_patch = false, auto_minor = false, channel = 'stable', window_start = NULL,
      window_end = NULL, window_timezone = 'UTC', soak_hours = 24, security_soak_hours = 2,
      paused = false, paused_reason = NULL, paused_at = NULL, paused_until = NULL,
      paused_by = NULL WHERE id = 1`;
    await tx`UPDATE email_config SET transport = 'none', from_address = '', config_json = '{}'
      WHERE id = 1`;
    // The last check got an answer (#2021), whatever a test left behind.
    await tx`UPDATE release_check_cache SET failed_at = NULL, failed_problem = NULL,
      failed_message = NULL WHERE id = 1`;
  });
}

async function wipeUsers(): Promise<void> {
  await admin(async (tx) => {
    for (const email of [OWNER_EMAIL, EDITOR_EMAIL]) {
      await tx`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE email = ${email})`;
      await tx`DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE email = ${email})`;
      await tx`DELETE FROM users WHERE email = ${email}`;
    }
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipeUsers();
  owner = await createUser(OWNER_EMAIL, ["owner"]);
  editor = await createUser(EDITOR_EMAIL, ["editor"]);
});

afterAll(async () => {
  await resetState();
  await wipeUsers();
});

beforeEach(async () => {
  await resetState();
  ownerSession = await login(OWNER_EMAIL);
  editorSession = await login(EDITOR_EMAIL);
});

describe("pause / resume / set (Owner + step-up)", () => {
  it("pausing needs the Owner and a password confirmation; the AI cannot", async () => {
    const until = new Date(Date.now() + 86_400_000).toISOString();
    expect(
      message(
        await run(AI, "platform_update_policy.pause", {
          until,
          sessionHash: ownerSession,
        }),
      ),
    ).toBe("ActorScopeRejected");
    expect(
      message(
        await run(owner, "platform_update_policy.pause", {
          until,
          sessionHash: ownerSession,
        }),
      ),
    ).toStartWith("step_up_required:");
    expect(
      message(
        await run(editor, "platform_update_policy.pause", {
          until,
          sessionHash: editorSession,
        }),
      ),
    ).toContain("platform.update");

    await stepUp(owner, ownerSession);
    const paused = await okValue<{ paused: boolean; pausedUntil: string; pausedByOwner: boolean }>(
      owner,
      "platform_update_policy.pause",
      { until, reason: "Launch week", sessionHash: ownerSession },
    );
    expect(paused).toMatchObject({ paused: true, pausedByOwner: true });
    expect(new Date(paused.pausedUntil).toISOString()).toBe(until);
    // The sign-in was used up.
    expect(
      message(
        await run(owner, "platform_update_policy.resume", {
          sessionHash: ownerSession,
        }),
      ),
    ).toStartWith("step_up_required:");
    const audit = await admin(
      (tx) => tx`SELECT result_summary FROM audit_events
                  WHERE operation = 'platform_update_policy.pause' AND succeeded`,
    );
    expect((audit as unknown as { result_summary: string }[]).at(-1)?.result_summary).toContain(
      "paused until",
    );
  });

  it("refuses a pause that ends in the past", async () => {
    await stepUp(owner, ownerSession);
    const r = await run(owner, "platform_update_policy.pause", {
      until: new Date(Date.now() - 60_000).toISOString(),
      sessionHash: ownerSession,
    });
    expect(message(r)).toContain("must end in the future");
  });

  it("saving the policy keeps the pause; resume lifts it", async () => {
    await stepUp(owner, ownerSession);
    await okValue(owner, "platform_update_policy.pause", {
      until: null,
      sessionHash: ownerSession,
    });
    await stepUp(owner, ownerSession);
    const saved = await okValue<{ paused: boolean; securitySoakHours: number }>(
      owner,
      "platform_update_policy.set",
      { policy: { ...POLICY, securitySoakHours: 0 }, sessionHash: ownerSession },
    );
    expect(saved).toMatchObject({ paused: true, securitySoakHours: 0 });
    await stepUp(owner, ownerSession);
    const resumed = await okValue<{ paused: boolean; pausedUntil: string | null }>(
      owner,
      "platform_update_policy.resume",
      { sessionHash: ownerSession },
    );
    expect(resumed).toMatchObject({ paused: false, pausedUntil: null });
    await stepUp(owner, ownerSession);
    expect(
      message(
        await run(owner, "platform_update_policy.resume", {
          sessionHash: ownerSession,
        }),
      ),
    ).toContain("not paused");
  });

  it("rejects a security soak longer than the normal soak", async () => {
    const r = await run(owner, "platform_update_policy.set", {
      policy: { ...POLICY, securitySoakHours: 48 },
      sessionHash: ownerSession,
    });
    expect(r.ok === false && r.error.kind).toBe("ValidationFailed");
  });
});

describe("platform_updates.scheduler_tick", () => {
  it("is system-only: the AI and the Owner cannot run it", async () => {
    for (const ctx of [AI, owner]) {
      const r = await run(ctx, "platform_updates.scheduler_tick", {
        holder: "x",
        intervalSeconds: 900,
        candidates: [],
        upgraderAvailable: true,
        upgraderProblem: null,
        convergeAvailable: true,
      });
      expect(r.ok).toBe(false);
    }
  });

  it("queues an automatic install like a manual one, once, under a lease", async () => {
    await setPolicy();
    await setLatest(NEXT_PATCH, 48);
    // Five instances tick at once: one decides.
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => tick()));
    expect(results.filter((r) => r.ran)).toHaveLength(1);
    const winner = results.find((r) => r.ran);
    expect(winner).toMatchObject({ action: "install" });

    const rows = await requests();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      target_version: NEXT_PATCH,
      trigger: "auto",
      auto_basis: "patch",
      requested_by: null,
      status: "pending",
    });
    expect(winner?.requestId).toBe(rows[0]?.id as string);
    const events = await admin(
      (tx) =>
        tx`SELECT phase, message FROM platform_update_events WHERE request_id = ${rows[0]?.id}::uuid`,
    );
    expect((events as unknown as { message: string }[])[0]?.message).toContain(
      "Automatic install queued by the update policy",
    );
    const audit = await admin(
      (tx) => tx`SELECT actor_id::text AS actor_id, result_summary FROM audit_events
                  WHERE operation = 'platform_updates.scheduler_tick' AND entity_id = ${rows[0]?.id}`,
    );
    expect((audit as unknown as { actor_id: string; result_summary: string }[])[0]).toMatchObject({
      actor_id: SYSTEM.actorId,
      result_summary: `queued automatic ${CAELO_VERSION} → ${NEXT_PATCH} (patch)`,
    });
    expect((await notifications()).map((n) => n.dedupe_key)).toEqual([`scheduled:${NEXT_PATCH}`]);

    // Later ticks: no second request, no second email.
    await expireLease();
    const again = await tick();
    expect(again).toMatchObject({ ran: true, action: "wait", requestId: null });
    expect(again.reason).toContain("under way");
    expect(await requests()).toHaveLength(1);
    expect(await notifications()).toHaveLength(1);
  });

  it("#2021: installs nothing by itself from a list a failed check left behind", async () => {
    await setPolicy();
    await setLatest(NEXT_PATCH, 48);
    // The last check failed: the release stays known, for the Owner.
    await admin(
      (tx) => tx`
        UPDATE release_check_cache
           SET fetched_at = now(), failed_at = now(), failed_problem = 'rate_limited',
               failed_message = 'GitHub is limiting how often this server may ask until 17:40 UTC.'
         WHERE id = 1`,
    );
    // The scheduler reads no candidates from such a list (readCandidates).
    const blind = await tick(FACTS, { candidates: [] });
    expect(blind).toMatchObject({ ran: true, action: "none" });
    expect(blind.reason).toContain("last check for new releases failed");
    expect(blind.reason).toContain("17:40 UTC");
    expect(await requests()).toHaveLength(0);

    // A check that gets an answer: the release installs as before.
    await admin(
      (tx) => tx`
        UPDATE release_check_cache
           SET fetched_at = now(), failed_at = NULL, failed_problem = NULL, failed_message = NULL
         WHERE id = 1`,
    );
    await expireLease();
    expect(await tick()).toMatchObject({ ran: true, action: "install" });
    expect(await requests()).toHaveLength(1);
  });

  it("never retries a release whose automatic attempt ended", async () => {
    await setPolicy();
    await setLatest(NEXT_PATCH, 48);
    await tick();
    await admin(
      (tx) => tx`UPDATE platform_update_requests SET status = 'refused', finished_at = now(),
                   status_reason = 'Not installed automatically: outside the maintenance window.'`,
    );
    await expireLease();
    const r = await tick();
    expect(r.action).toBe("notify");
    expect(r.reason).toContain("already tried");
    expect(await requests()).toHaveLength(1);
    // The refusal gets its own email; no extra "available" mail.
    expect((await notifications()).map((n) => n.kind)).toEqual(["scheduled", "failed"]);
  });

  it("does not queue next to an update already in flight", async () => {
    await setPolicy();
    await setLatest(NEXT_PATCH, 48);
    await admin(
      (
        tx,
      ) => tx`INSERT INTO platform_update_requests (target_version, from_version, trigger, requested_by)
                 VALUES (${NEXT_PATCH}, ${CAELO_VERSION}, 'manual', ${owner.actorId}::uuid)`,
    );
    const r = await tick();
    expect(r).toMatchObject({ action: "wait", requestId: null });
    expect(await requests()).toHaveLength(1);
  });

  it("security fixes use their own shorter soak; others wait theirs out", async () => {
    await setPolicy({ autoPatch: false });
    await setLatest(NEXT_PATCH, 3);
    const normal = await tick(FACTS);
    expect(normal.action).toBe("notify");
    await expireLease();
    await setPolicy();
    const waiting = await tick(FACTS);
    expect(waiting.action).toBe("wait");
    const status = await okValue<{ lastAction: string; lastWaitUntil: string }>(
      AI,
      "platform_updates.scheduler_status",
      {},
    );
    expect(status.lastAction).toBe("wait");
    expect(Date.parse(status.lastWaitUntil)).toBeGreaterThan(Date.now() + 20 * 3_600_000);
    await expireLease();
    const security = await tick(SECURITY);
    expect(security.action).toBe("install");
    expect((await requests())[0]?.auto_basis).toBe("security");
  });

  it("infra-changing releases on an install without a converge job only notify (never queued)", async () => {
    await setPolicy();
    await setLatest(NEXT_MINOR, 48);
    await setPolicy({ autoMinor: true, autoConverge: true });
    const r = await tick({ ...FACTS, infraChange: true }, { convergeAvailable: false });
    expect(r.action).toBe("needs_cloud_shell");
    expect(await requests()).toHaveLength(0);
    const [n] = await notifications();
    expect(n).toMatchObject({ kind: "needs_cloud_shell", target_version: NEXT_MINOR });
    expect(n?.body).toContain("Cloud Shell");
  });

  it("auto_converge off: an infra change is announced for the Owner to install, never queued", async () => {
    await setLatest(NEXT_MINOR, 48);
    await setPolicy({ autoMinor: true, autoConverge: false });
    const r = await tick({ ...FACTS, infraChange: true });
    expect(r.action).toBe("manual");
    expect(await requests()).toHaveLength(0);
  });

  it("auto_converge on: the scheduler queues the infra change for the converge job (#819)", async () => {
    await setLatest(NEXT_MINOR, 48);
    await setPolicy({ autoMinor: true, autoConverge: true });
    const r = await tick({ ...FACTS, infraChange: true });
    expect(r.action).toBe("install");
    expect(r.startRoute).toBe("converge");
    const rows = (await admin((tx) => tx`SELECT route, trigger FROM platform_update_requests`)) as {
      route: string;
      trigger: string;
    }[];
    expect(rows).toEqual([{ route: "converge", trigger: "auto" }]);
  });

  it("notify mode emails once per release, and nothing when up to date", async () => {
    await setLatest(NEXT_PATCH, 1);
    expect((await tick()).action).toBe("notify");
    await expireLease();
    await tick();
    expect((await notifications()).map((n) => n.kind)).toEqual(["available"]);
    await setLatest(CAELO_VERSION, 1);
    await expireLease();
    expect((await tick(FACTS, { factsVersion: null })).action).toBe("none");
    expect(await notifications()).toHaveLength(1);
  });

  it("installs the older release whose soak is over when a newer one is still soaking (#1910)", async () => {
    await setPolicy();
    const NEWER = `${MAJ}.${MIN}.${PAT + 2}`;
    await setLatest(NEWER, 10);
    await admin(
      (tx) =>
        tx`UPDATE release_check_cache SET recent_releases = (${JSON.stringify([
          { version: NEWER, publishedAt: new Date(Date.now() - 10 * 3_600_000).toISOString() },
          { version: NEXT_PATCH, publishedAt: new Date(Date.now() - 30 * 3_600_000).toISOString() },
        ])}::text)::jsonb WHERE id = 1`,
    );
    const both = [
      { version: NEWER, facts: FACTS, plugins: [] },
      { version: NEXT_PATCH, facts: FACTS, plugins: [] },
    ];
    const r = await tick(FACTS, { candidates: both });
    expect(r.action).toBe("install");
    expect((await requests()).map((q) => q.target_version)).toEqual([NEXT_PATCH]);
  });

  it("leaves a release the newest one withdraws to the Owner (#1910)", async () => {
    await setPolicy();
    const NEWER = `${MAJ}.${MIN}.${PAT + 2}`;
    await setLatest(NEWER, 10);
    await admin(
      (tx) =>
        tx`UPDATE release_check_cache SET recent_releases = (${JSON.stringify([
          { version: NEWER, publishedAt: new Date(Date.now() - 10 * 3_600_000).toISOString() },
          { version: NEXT_PATCH, publishedAt: new Date(Date.now() - 30 * 3_600_000).toISOString() },
        ])}::text)::jsonb WHERE id = 1`,
    );
    const r = await tick(FACTS, {
      candidates: [
        { version: NEWER, facts: { ...FACTS, withdrawn: [NEXT_PATCH] }, plugins: [] },
        { version: NEXT_PATCH, facts: FACTS, plugins: [] },
      ],
    });
    expect(r.action).toBe("wait");
    expect(await requests()).toHaveLength(0);
  });

  it("refuses a queued automatic install of a release a later one withdraws (#1910)", async () => {
    await setPolicy();
    const NEWER = `${MAJ}.${MIN}.${PAT + 2}`;
    await setLatest(NEWER, 10);
    await admin(
      (tx) =>
        tx`UPDATE release_check_cache SET recent_releases = (${JSON.stringify([
          { version: NEWER, publishedAt: new Date(Date.now() - 10 * 3_600_000).toISOString() },
          { version: NEXT_PATCH, publishedAt: new Date(Date.now() - 30 * 3_600_000).toISOString() },
        ])}::text)::jsonb WHERE id = 1`,
    );
    // Queued earlier; its start was lost, so the upgrader never claimed it.
    await admin(
      (tx) => tx`INSERT INTO platform_update_requests
                   (target_version, from_version, trigger, auto_basis, route, requested_at)
                 VALUES (${NEXT_PATCH}, ${CAELO_VERSION}, 'auto', 'patch', 'app_roll',
                         now() - interval '1 hour')`,
    );
    const r = await tick(FACTS, {
      candidates: [
        { version: NEWER, facts: { ...FACTS, withdrawn: [NEXT_PATCH] }, plugins: [] },
        { version: NEXT_PATCH, facts: FACTS, plugins: [] },
      ],
    });
    // Not restarted, and the decision moves on to the newer release.
    expect(r.restartRequestId).toBeNull();
    expect(r.action).toBe("wait");
    const [request] = (await admin(
      (tx) => tx`SELECT status, refusal_codes, status_reason FROM platform_update_requests`,
    )) as unknown as { status: string; refusal_codes: string[]; status_reason: string }[];
    expect(request?.status).toBe("refused");
    expect(request?.refusal_codes).toEqual(["withdrawn"]);
    expect(request?.status_reason).toContain(`withdrew v${NEXT_PATCH}`);
  });

  it("decides again when the due-table lets the task run a few seconds early (#1911)", async () => {
    await setPolicy();
    await setLatest(NEXT_PATCH, 1);
    // caelo-cms.com: decided at 07:50:12, the next run reached the op at 08:05:01.
    const lastRunSecondsAgo = 15 * 60 - 11;
    await admin(
      (tx) => tx`UPDATE platform_update_scheduler
                   SET last_run_at = now() - make_interval(secs => ${lastRunSecondsAgo}) WHERE id = 1`,
    );
    expect((await tick(FACTS, { intervalSeconds: AUTO_UPDATE_LEASE_SECONDS })).ran).toBe(true);
    // A second run in the same interval still decides nothing.
    expect((await tick(FACTS, { intervalSeconds: AUTO_UPDATE_LEASE_SECONDS })).ran).toBe(false);
  });

  it("decides nothing when the release moved on mid-tick", async () => {
    await setPolicy();
    await setLatest(NEXT_MINOR, 48);
    const r = await tick(FACTS, { factsVersion: NEXT_PATCH });
    expect(r.action).toBe("blocked");
    expect(await notifications()).toHaveLength(0);
    expect(await requests()).toHaveLength(0);
  });

  it("waits while paused, and lifts an Owner pause whose end has passed", async () => {
    await setPolicy();
    await setLatest(NEXT_PATCH, 48);
    await admin(
      (tx) => tx`UPDATE platform_update_policy SET paused = true, paused_at = now(),
                   paused_reason = 'Launch week', paused_by = ${owner.actorId}::uuid,
                   paused_until = now() + interval '1 day' WHERE id = 1`,
    );
    const waiting = await tick();
    expect(waiting.action).toBe("wait");
    expect(waiting.reason).toContain("paused by the Owner");
    expect(await requests()).toHaveLength(0);

    await admin(
      (tx) => tx`UPDATE platform_update_policy SET paused_until = now() - interval '1 minute'`,
    );
    await expireLease();
    const resumed = await tick();
    expect(resumed.action).toBe("install");
    const policy = await okValue<{ paused: boolean }>(AI, "platform_update_policy.get", {});
    expect(policy.paused).toBe(false);
  });

  it("ends a dead automatic run, pauses, and emails the Owner", async () => {
    await setPolicy();
    await setLatest(NEXT_PATCH, 48);
    await admin(
      (tx) => tx`INSERT INTO platform_update_requests
                   (target_version, from_version, trigger, auto_basis, status, started_at)
                 VALUES (${NEXT_PATCH}, ${CAELO_VERSION}, 'auto', 'patch', 'running',
                         now() - interval '3 hours')`,
    );
    const r = await tick();
    expect(r.action).toBe("notify");
    expect((await requests())[0]?.status).toBe("failed");
    const policy = await okValue<{ paused: boolean; pausedByOwner: boolean }>(
      AI,
      "platform_update_policy.get",
      {},
    );
    expect(policy).toMatchObject({ paused: true, pausedByOwner: false });
    const [n] = await notifications();
    expect(n).toMatchObject({ kind: "failed" });
    expect(n?.body).toContain("paused until you resume");
  });

  it("closes a Cloud Shell step for the running release, and audits it (#817)", async () => {
    await setLatest(NEXT_PATCH, 48);
    const rows = (await admin(
      (tx) => tx`INSERT INTO platform_update_requests
                   (target_version, from_version, trigger, auto_basis, status, status_reason,
                    started_at, finished_at)
                 VALUES (${CAELO_VERSION}, '0.0.1', 'auto', 'patch', 'needs_cloud_shell',
                         'changes the cloud setup', now(), now())
                 RETURNING id::text AS id`,
    )) as unknown as { id: string }[];
    const id = rows[0]?.id as string;
    await tick();
    expect((await requests()).find((r) => r.id === id)?.status).toBe("superseded");
    const audits = (await admin(
      (tx) => tx`SELECT result_summary FROM audit_events
                  WHERE operation = 'platform_updates.scheduler_tick' AND entity_id = ${id}::uuid`,
    )) as unknown as { result_summary: string }[];
    expect(audits.map((a) => a.result_summary)).toEqual([
      `superseded: No longer needed: this install runs v${CAELO_VERSION} now.`,
    ]);
  });

  it("emails how automatic installs ended, once each", async () => {
    await setLatest(CAELO_VERSION, 1);
    await admin(
      (tx) => tx`INSERT INTO platform_update_requests
                   (target_version, from_version, trigger, auto_basis, status, started_at, finished_at)
                 VALUES (${NEXT_PATCH}, ${CAELO_VERSION}, 'auto', 'patch', 'succeeded', now(), now()),
                        (${NEXT_MINOR}, ${CAELO_VERSION}, 'auto', 'minor', 'needs_cloud_shell', now(), now())`,
    );
    await tick(FACTS, { factsVersion: null });
    await expireLease();
    await tick(FACTS, { factsVersion: null });
    const kinds = (await notifications()).map((n) => n.kind).sort();
    expect(kinds).toEqual(["installed", "needs_cloud_shell"]);
  });

  it("asks to start the upgrader again for a request it never claimed", async () => {
    await admin(
      (tx) => tx`INSERT INTO platform_update_requests
                   (target_version, from_version, trigger, auto_basis, requested_at)
                 VALUES (${NEXT_PATCH}, ${CAELO_VERSION}, 'auto', 'patch', now() - interval '20 minutes')
                 RETURNING id`,
    );
    const [req] = await requests();
    const r = await tick(FACTS, { factsVersion: null });
    expect(r.restartRequestId).toBe(req?.id as string);
  });

  it("#2021: does not start a pending automatic install again while the last check failed", async () => {
    await setLatest(NEXT_PATCH, 48);
    await admin(
      (tx) => tx`INSERT INTO platform_update_requests
                   (target_version, from_version, trigger, auto_basis, requested_at)
                 VALUES (${NEXT_PATCH}, ${CAELO_VERSION}, 'auto', 'patch', now() - interval '20 minutes')
                 RETURNING id`,
    );
    const [req] = await requests();
    await admin(
      (tx) => tx`
        UPDATE release_check_cache
           SET fetched_at = now(), failed_at = now(), failed_problem = 'unreachable',
               failed_message = 'Could not reach GitHub from this server.'
         WHERE id = 1`,
    );
    // A later release may have withdrawn it; the tick cannot tell.
    const blind = await tick(FACTS, { candidates: [] });
    expect(blind).toMatchObject({ ran: true, restartRequestId: null, startRoute: null });
    expect((await requests())[0]).toMatchObject({ id: req?.id, status: "pending" });

    // A check gets an answer: it is started again.
    await admin(
      (tx) => tx`
        UPDATE release_check_cache
           SET fetched_at = now(), failed_at = NULL, failed_problem = NULL, failed_message = NULL
         WHERE id = 1`,
    );
    await expireLease();
    expect((await tick()).restartRequestId).toBe(req?.id as string);
  });
});

describe("platform_updates.skip_scheduled (#868)", () => {
  const skip = (ctx: ExecutionContext, version: string, sessionHash: string) =>
    run(ctx, "platform_updates.skip_scheduled", { version, sessionHash });

  it("needs the Owner and a password confirmation; the AI and an editor cannot", async () => {
    expect(message(await skip(AI, NEXT_PATCH, ownerSession))).toMatch(/actor|scope|not allowed/i);
    // No confirmation yet.
    expect(message(await skip(owner, NEXT_PATCH, ownerSession))).toContain("step_up_required");
    await stepUp(editor, editorSession).catch(() => {});
    expect(message(await skip(editor, NEXT_PATCH, editorSession))).toMatch(/permission|Owner/);
    expect(
      (await admin((tx) => tx`SELECT skipped_version FROM platform_update_scheduler`))[0],
    ).toEqual({ skipped_version: null });
  });

  it("a skipped release is offered, not installed; a newer one installs again; audited", async () => {
    await setPolicy();
    await setLatest(NEXT_PATCH, 2);
    const waiting = await tick();
    expect(waiting.action).toBe("wait");
    expect((await notifications()).map((n) => n.dedupe_key)).toEqual([`scheduled:${NEXT_PATCH}`]);

    await stepUp(owner, ownerSession);
    expect(
      await okValue(owner, "platform_updates.skip_scheduled", {
        version: NEXT_PATCH,
        sessionHash: ownerSession,
      }),
    ).toEqual({ skippedVersion: NEXT_PATCH });
    // The status says so at once, before the next tick.
    const status = await okValue<{
      lastAction: string;
      lastReason: string;
      skippedVersion: string;
      lastWaitUntil: string | null;
    }>(AI, "platform_updates.scheduler_status", {});
    expect(status).toMatchObject({
      lastAction: "notify",
      skippedVersion: NEXT_PATCH,
      lastWaitUntil: null,
    });
    expect(status.lastReason).toContain(`skipped the automatic install of v${NEXT_PATCH}`);
    const audit = await admin(
      (tx) => tx`SELECT result_summary FROM audit_events
                  WHERE operation = 'platform_updates.skip_scheduled' AND succeeded
                    AND actor_id = ${owner.actorId}::uuid`,
    );
    expect(audit as unknown as { result_summary: string }[]).toEqual([
      { result_summary: `skipped the automatic install of v${NEXT_PATCH}` },
    ]);
    // The confirmation was spent.
    expect(message(await skip(owner, NEXT_PATCH, ownerSession))).toContain("step_up_required");

    // Soak over: still not queued, and no second email.
    await setLatest(NEXT_PATCH, 48);
    await expireLease();
    const offered = await tick();
    expect(offered.action).toBe("notify");
    expect(offered.reason).toContain("skipped");
    expect(await requests()).toHaveLength(0);
    expect(await notifications()).toHaveLength(1);

    // A newer release installs automatically again.
    const NEWER = `${MAJ}.${MIN}.${PAT + 2}`;
    await setLatest(NEWER, 48);
    await expireLease();
    expect((await tick()).action).toBe("install");
    expect((await requests()).map((r) => r.target_version)).toEqual([NEWER]);
  });

  it("refuses a release that is not newer, or whose install already started", async () => {
    await stepUp(owner, ownerSession);
    expect(message(await skip(owner, CAELO_VERSION, ownerSession))).toContain("already runs");
    await admin(
      (
        tx,
      ) => tx`INSERT INTO platform_update_requests (target_version, from_version, trigger, auto_basis)
                 VALUES (${NEXT_PATCH}, ${CAELO_VERSION}, 'auto', 'patch')`,
    );
    expect(message(await skip(owner, NEXT_PATCH, ownerSession))).toContain("already started");
  });
});

describe("platform_updates.record_trigger for automatic requests", () => {
  it("the scheduler records its own starts, not the Owner's", async () => {
    const rows = (await admin(
      (
        tx,
      ) => tx`INSERT INTO platform_update_requests (target_version, from_version, trigger, auto_basis)
                 VALUES (${NEXT_PATCH}, ${CAELO_VERSION}, 'auto', 'patch')
                 RETURNING id::text AS id`,
    )) as unknown as { id: string }[];
    const auto = rows[0]?.id as string;
    await okValue(SYSTEM, "platform_updates.record_trigger", {
      requestId: auto,
      outcome: { started: true, execution: "exec-auto-1" },
    });
    await admin((tx) => tx`DELETE FROM platform_update_requests`);
    const manual = (
      (await admin(
        (
          tx,
        ) => tx`INSERT INTO platform_update_requests (target_version, from_version, trigger, requested_by)
                   VALUES (${NEXT_PATCH}, ${CAELO_VERSION}, 'manual', ${owner.actorId}::uuid)
                   RETURNING id::text AS id`,
      )) as unknown as { id: string }[]
    )[0]?.id as string;
    const r = await run(SYSTEM, "platform_updates.record_trigger", {
      requestId: manual,
      outcome: { started: true, execution: "x" },
    });
    expect(message(r)).toContain("No such update request");
    expect(
      (
        await run(AI, "platform_updates.record_trigger", {
          requestId: manual,
          outcome: { started: true, execution: "x" },
        })
      ).ok,
    ).toBe(false);
  });
});

describe("the outbox", () => {
  it("one sender per email, Owners as recipients, delivery recorded", async () => {
    await setLatest(NEXT_PATCH, 1);
    await tick();
    const claims = await Promise.all(
      [1, 2].map(() =>
        okValue<{ notifications: { id: string }[]; recipients: string[] }>(
          SYSTEM,
          "platform_updates.notification_claim",
          { limit: 10 },
        ),
      ),
    );
    const claimed = claims.flatMap((c) => c.notifications.map((n) => n.id));
    expect(claimed).toHaveLength(1);
    const withRows = claims.find((c) => c.notifications.length > 0);
    expect(withRows?.recipients).toContain(OWNER_EMAIL);
    expect(withRows?.recipients).not.toContain(EDITOR_EMAIL);
    await okValue(SYSTEM, "platform_updates.notification_finish", {
      id: claimed[0],
      status: "sent",
      detail: null,
      recipients: [OWNER_EMAIL],
    });
    const [n] = await notifications();
    expect(n).toMatchObject({ delivery_status: "sent", recipients: [OWNER_EMAIL] });
    // The AI sees what went out, and cannot claim or finish.
    const status = await okValue<{ notifications: { deliveryStatus: string }[] }>(
      AI,
      "platform_updates.scheduler_status",
      {},
    );
    expect(status.notifications[0]?.deliveryStatus).toBe("sent");
    expect((await run(AI, "platform_updates.notification_claim", { limit: 1 })).ok).toBe(false);
  });
});

describe("runAutoUpdateTick (the loop's body)", () => {
  const startedRuns: string[] = [];
  const trigger: UpgraderTrigger = {
    async start() {
      startedRuns.push(`run-${startedRuns.length + 1}`);
      return startedRuns.at(-1) as string;
    },
    async latest() {
      return null;
    },
  };
  const manifest = (version: string, infraContractVersion: number) => ({
    ok: true as const,
    manifest: {
      manifestVersion: 1 as const,
      version,
      channel: "stable" as const,
      digests: {
        admin: `sha256:${"a".repeat(64)}`,
        gateway: `sha256:${"b".repeat(64)}`,
        ops: `sha256:${"c".repeat(64)}`,
      },
      // At or below every installed version, the source tree's 0.0.0
      // included: these releases apply directly. A floor above the install
      // (the 0.1.0 these fixtures had) is a release the target's own job
      // refuses (`min-from-version`), which the scheduler no longer queues
      // when it cannot see a way (#1993; see the test below).
      minFromVersion: "0.0.0",
      infraContractVersion,
      migrations: {
        contract: false,
        lastContractVersion: null,
        head: "0271_platform_auto_updates",
      },
      security: false,
      advisories: [],
      // #1894 — a release newer than this code names its plugins; none here.
      plugins: [],
    },
  });

  it("queues, starts the upgrader, and records that email is not set up", async () => {
    await setPolicy({ soakHours: 0, securitySoakHours: 0 });
    await setLatest(NEXT_PATCH, 1);
    const lines: string[] = [];
    const out = await runAutoUpdateTick({
      adapter,
      registry,
      upgrader: () => ({ ok: true, trigger }),
      converge: () => ({ ok: true, trigger: null }),
      readManifest: async (v) => manifest(v, 2),
      provider: "gcp",
      holder: "test",
      log: (l) => lines.push(l),
    });
    expect(out).toMatchObject({ ran: true, action: "install" });
    expect(startedRuns).toHaveLength(1);
    const events = await admin(
      (tx) =>
        tx`SELECT message FROM platform_update_events WHERE request_id = ${out.requestId}::uuid ORDER BY id`,
    );
    expect((events as unknown as { message: string }[]).map((e) => e.message).join("\n")).toContain(
      "Upgrader started (run run-1)",
    );
    const [n] = await notifications();
    expect(n).toMatchObject({ kind: "scheduled", delivery_status: "no_transport" });
    expect(lines.join("\n")).toContain("not sent");
  });

  it("#1993: queues nothing for a release above its direct floor when no release list is stored", async () => {
    await setPolicy({ soakHours: 0, securitySoakHours: 0 });
    // setLatest stores no release list (recent_releases NULL).
    await setLatest(NEXT_PATCH, 1);
    const above = async (v: string) => {
      const m = manifest(v, 2);
      return { ...m, manifest: { ...m.manifest, minFromVersion: NEXT_PATCH } };
    };
    const out = await runAutoUpdateTick({
      adapter,
      registry,
      upgrader: () => ({ ok: true, trigger }),
      converge: () => ({ ok: true, trigger: null }),
      readManifest: above,
      provider: "gcp",
      holder: "test",
      log: () => {},
    });
    expect(out).toMatchObject({ ran: true, requestId: null });
    expect(out.action).not.toBe("install");
    expect(await requests()).toHaveLength(0);
  });

  it("does not queue an infra-changing release; sends the email through the transport", async () => {
    await setPolicy({ soakHours: 0, securitySoakHours: 0 });
    await setLatest(NEXT_PATCH, 1);
    await admin(
      (tx) => tx`UPDATE email_config SET transport = 'resend', from_address = 'caelo@example.com',
                   config_json = '{"apiKey":"re_test_key"}' WHERE id = 1`,
    );
    const sent: { to: string; subject: string }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === "https://api.resend.com/emails") {
        const body = JSON.parse(String(init?.body)) as { to: string[]; subject: string };
        sent.push({ to: body.to[0] as string, subject: body.subject });
        return new Response(JSON.stringify({ id: "msg-1" }), { status: 200 });
      }
      return realFetch(url, init);
    }) as typeof fetch;
    try {
      const out = await runAutoUpdateTick({
        adapter,
        registry,
        upgrader: () => ({ ok: true, trigger }),
        converge: () => ({ ok: true, trigger: null }),
        // The installed release was converged to contract 2; the new one needs 3.
        readManifest: async (v) => manifest(v, v === CAELO_VERSION ? 2 : 3),
        provider: "gcp",
        holder: "test",
        log: () => {},
      });
      expect(out).toMatchObject({ action: "needs_cloud_shell", requestId: null, delivered: 1 });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(await requests()).toHaveLength(0);
    expect(sent).toEqual([
      { to: OWNER_EMAIL, subject: `Caelo v${NEXT_PATCH} needs you to install it in Cloud Shell` },
    ]);
    const [n] = await notifications();
    expect(n).toMatchObject({ delivery_status: "sent", recipients: [OWNER_EMAIL] });
  });

  it("auto_converge on: starts the CONVERGE job for an infra-changing release, never the upgrader (#819)", async () => {
    await setPolicy({ soakHours: 0, securitySoakHours: 0, autoConverge: true });
    await setLatest(NEXT_PATCH, 1);
    const convergeRuns: string[] = [];
    const before = startedRuns.length;
    const convergeJob: UpgraderTrigger = {
      async start() {
        convergeRuns.push("converge-1");
        return "converge-1";
      },
      async latest() {
        return null;
      },
    };
    const out = await runAutoUpdateTick({
      adapter,
      registry,
      upgrader: () => ({ ok: true, trigger }),
      converge: () => ({ ok: true, trigger: convergeJob }),
      readManifest: async (v) => manifest(v, v === CAELO_VERSION ? 2 : 3),
      provider: "gcp",
      holder: "test",
      log: () => {},
    });
    expect(out).toMatchObject({ ran: true, action: "install" });
    expect(convergeRuns).toEqual(["converge-1"]);
    expect(startedRuns.length).toBe(before);
    const rows = (await admin(
      (tx) => tx`SELECT route FROM platform_update_requests WHERE id = ${out.requestId}::uuid`,
    )) as { route: string }[];
    expect(rows[0]?.route).toBe("converge");
  });

  it("an unreadable manifest blocks and says so", async () => {
    await setPolicy({ soakHours: 0, securitySoakHours: 0 });
    await setLatest(NEXT_PATCH, 1);
    const out = await runAutoUpdateTick({
      adapter,
      registry,
      upgrader: () => ({ ok: true, trigger }),
      converge: () => ({ ok: true, trigger: null }),
      readManifest: async () => ({ ok: false, message: "HTTP 404" }),
      provider: "gcp",
      holder: "test",
      log: () => {},
    });
    expect(out.action).toBe("blocked");
    const status = await okValue<{ lastReason: string }>(
      AI,
      "platform_updates.scheduler_status",
      {},
    );
    expect(status.lastReason).toContain("HTTP 404");
    expect(await requests()).toHaveLength(0);
  });
});

describe("runAutoUpdateTick on self-hosted: through the update agent", () => {
  const manifest = (version: string) => ({
    ok: true as const,
    manifest: {
      manifestVersion: 1 as const,
      version,
      channel: "stable" as const,
      digests: {
        admin: `sha256:${"a".repeat(64)}`,
        gateway: `sha256:${"b".repeat(64)}`,
        ops: `sha256:${"c".repeat(64)}`,
      },
      // At or below every installed version (see the gcp fixture above).
      minFromVersion: "0.0.0",
      // Ignored on self-hosted: its Compose setup is rendered by the release itself.
      infraContractVersion: 9,
      migrations: {
        contract: false,
        lastContractVersion: null,
        head: "0271_platform_auto_updates",
      },
      security: false,
      advisories: [],
      // #1894 — a release newer than this code names its plugins; none here.
      plugins: [],
    },
  });
  const readAgent = async (): Promise<PlatformUpdateAgentStatus | null> =>
    (
      await okValue<{ agent: PlatformUpdateAgentStatus | null }>(
        SYSTEM,
        "platform_updates.agent_status",
        {},
      )
    ).agent;
  const tickSelfHosted = () =>
    runAutoUpdateTick({
      adapter,
      registry,
      // What the admin wires on self-hosted (lib/server/upgrader.ts).
      upgrader: () => ({ ok: true, trigger: agentUpgraderTrigger(readAgent) }),
      converge: () => ({ ok: true, trigger: null }),
      readManifest: async (v) => manifest(v),
      provider: "self-hosted",
      holder: "test",
      log: () => {},
    });
  const beat = (minutesAgo: number, problem: string | null = null) =>
    admin(
      (tx) => tx`INSERT INTO platform_update_agent (id, agent_version, host, last_seen_at, problem)
                 VALUES (1, ${CAELO_VERSION}, 'box-1', now() - make_interval(mins => ${minutesAgo}), ${problem})
                 ON CONFLICT (id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at,
                   problem = EXCLUDED.problem`,
    );

  it("queues nothing while no agent is set up, and says so", async () => {
    await setPolicy({ soakHours: 0, securitySoakHours: 0 });
    await setLatest(NEXT_PATCH, 1);
    const out = await tickSelfHosted();
    expect(out.action).toBe("blocked");
    const status = await okValue<{ lastReason: string }>(
      AI,
      "platform_updates.scheduler_status",
      {},
    );
    expect(status.lastReason).toContain("update agent is not set up");
    expect(await requests()).toHaveLength(0);
  });

  it("queues nothing while the agent is silent or reports a problem", async () => {
    await setPolicy({ soakHours: 0, securitySoakHours: 0 });
    await setLatest(NEXT_PATCH, 1);
    await beat(30);
    expect((await tickSelfHosted()).action).toBe("blocked");
    await beat(0, "cosign is not installed on the server.");
    await expireLease();
    expect((await tickSelfHosted()).action).toBe("blocked");
    const status = await okValue<{ lastReason: string }>(
      AI,
      "platform_updates.scheduler_status",
      {},
    );
    expect(status.lastReason).toContain("cosign is not installed");
    expect(await requests()).toHaveLength(0);
  });

  it("with the agent checking in: the automatic request is queued for it", async () => {
    await setPolicy({ soakHours: 0, securitySoakHours: 0 });
    await setLatest(NEXT_PATCH, 1);
    await beat(0);
    const out = await tickSelfHosted();
    expect(out).toMatchObject({ ran: true, action: "install" });
    const [req] = await requests();
    expect(req).toMatchObject({
      id: out.requestId,
      trigger: "auto",
      auto_basis: "patch",
      requested_by: null,
      // Pending: the agent claims it on its next poll (job_claim), like a manual one.
      status: "pending",
    });
    const events = await admin(
      (tx) =>
        tx`SELECT message FROM platform_update_events WHERE request_id = ${out.requestId}::uuid ORDER BY id`,
    );
    expect((events as unknown as { message: string }[]).map((e) => e.message).join("\n")).toContain(
      "Upgrader started (run agent@box-1)",
    );
  });
});
