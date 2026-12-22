// SPDX-License-Identifier: MPL-2.0

/**
 * "Check now" on Settings → Updates against real Postgres (§6). GitHub is
 * replaced at the fetcher boundary only (`fetchImpl`); everything from the
 * status read to the cache write and the audit row runs for real.
 *
 *   - a check that reaches GitHub stores the release and audits it;
 *   - a failed check (GitHub rate limit) clears the release, stamps the time
 *     and comes back with the reason — the page then says "Last check failed";
 *   - within a minute of the last check the click is refused BEFORE any
 *     request goes to GitHub, and the op itself refuses a write that slipped
 *     past (a second click racing the first);
 *   - the release's route (#817): whether its manifest raises the
 *     infrastructure contract over the running release's;
 *   - humans only: the AI is rejected by scope; a human without settings.read
 *     is refused (and audited).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { CAELO_VERSION, type ExecutionContext, type ReleaseManifest } from "@caelo-cms/shared";
import { SQL } from "bun";
import type { PlatformUpdateStatus } from "../ops/platform-updates.js";
import { checkReleasesNow, type ReleaseFetch } from "../platform-updates/release-check.js";
import type { ManifestReader } from "../platform-updates/release-facts.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const P = `check-now-${Date.now()}`;
const READER_EMAIL = `${P}-reader@example.com`;
const NOBODY_EMAIL = `${P}-nobody@example.com`;

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: `${P}-system`,
};
const AI: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-000000000a1a",
  actorKind: "ai",
  requestId: `${P}-ai`,
};

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let reader: ExecutionContext;
let nobody: ExecutionContext;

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

/**
 * Put the last check `minutesAgo` back (null = never checked, the
 * migration's seed): a check that got an answer and found `latest`.
 */
async function lastCheck(minutesAgo: number | null, latest: string | null = null): Promise<void> {
  const at =
    minutesAgo === null
      ? new Date(0).toISOString()
      : new Date(Date.now() - minutesAgo * 60_000).toISOString();
  await admin(
    (tx) => tx`
      UPDATE release_check_cache
         SET latest_version = ${latest}, release_url = NULL, release_notes = NULL,
             published_at = NULL, latest_infra_change = NULL, infra_change_from = NULL,
             latest_owner_action = NULL,
             failed_at = NULL, failed_problem = NULL, failed_message = NULL,
             listed_at = ${latest === null ? null : at}::timestamptz,
             fetched_at = ${at}::timestamptz
       WHERE id = 1`,
  );
}

/** GitHub's answer once the address's unauthenticated quota is used up. */
const LIMITED = () =>
  new Response("{}", {
    status: 403,
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1791993600" },
  });

async function status(): Promise<PlatformUpdateStatus> {
  const r = await execute(registry, adapter, SYSTEM, "platform_updates.status", {});
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value as PlatformUpdateStatus;
}

async function audits(actorId: string): Promise<{ succeeded: boolean; summary: string }[]> {
  return admin(
    (tx) => tx`
      SELECT succeeded, result_summary AS summary FROM audit_events
       WHERE actor_id = ${actorId}::uuid AND operation = 'platform_updates.check_now'
       ORDER BY created_at`,
  );
}

async function createUser(email: string, roleNames: string[]): Promise<ExecutionContext> {
  const r = await execute(registry, adapter, SYSTEM, "users.create", {
    email,
    password: "harbor-lantern-quill-71",
    displayName: email.split("@")[0],
    roleNames,
  });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  const { userId } = r.value as { userId: string };
  return { actorId: userId, actorKind: "human", requestId: `${P}-${email}` };
}

/** A GitHub stand-in that counts its calls. */
function github(respond: () => Response): { fetchImpl: ReleaseFetch; calls: () => number } {
  let n = 0;
  return {
    fetchImpl: async () => {
      n += 1;
      return respond();
    },
    calls: () => n,
  };
}

const RELEASE = () =>
  Response.json({
    tag_name: "v99.1.0",
    html_url: "https://github.com/caelo-cms/caelo-cms/releases/tag/v99.1.0",
    body: "## Highlights\n\nChecked on demand.",
    published_at: "2026-10-14T08:00:00Z",
  });

const manifest = (version: string, infraContractVersion: number): ReleaseManifest => ({
  manifestVersion: 1,
  version,
  channel: "stable",
  digests: {
    admin: `sha256:${"a".repeat(64)}`,
    gateway: `sha256:${"b".repeat(64)}`,
    ops: `sha256:${"c".repeat(64)}`,
  },
  minFromVersion: "0.1.0",
  infraContractVersion,
  migrations: {
    contract: false,
    lastContractVersion: null,
    head: "0317_platform_update_superseded",
  },
  security: false,
  advisories: [],
});

/** The registry stand-in for the release's route: the given manifests, nothing else. */
function manifests(...list: ReleaseManifest[]): ManifestReader {
  return async (version) => {
    const m = list.find((x) => x.version === version);
    return m ? { ok: true, manifest: m } : { ok: false, message: `no manifest for v${version}` };
  };
}

/** No registry: the route stays unknown (null). */
const ROUTE = { readManifest: manifests(), provider: "gcp" } as const;

async function wipeUsers(): Promise<void> {
  await admin(async (tx) => {
    for (const email of [READER_EMAIL, NOBODY_EMAIL]) {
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
  // The Reviewer role holds settings.read (it may open Settings → Updates).
  reader = await createUser(READER_EMAIL, ["reviewer"]);
  nobody = await createUser(NOBODY_EMAIL, []);
});
beforeEach(() => lastCheck(null));
afterAll(async () => {
  await lastCheck(null);
  await wipeUsers();
  await adapter.close();
});

describe("checkReleasesNow + platform_updates.check_now", () => {
  it("stores the release GitHub names and audits the check", async () => {
    await lastCheck(40, "0.0.1");
    const gh = github(RELEASE);
    const r = await checkReleasesNow({
      registry,
      adapter,
      ctx: reader,
      fetchImpl: gh.fetchImpl,
      ...ROUTE,
    });
    expect(r).toEqual({ ok: true, latestVersion: "99.1.0", source: "github" });
    expect(gh.calls()).toBe(1);

    const s = await status();
    expect(s.latestVersion).toBe("99.1.0");
    expect(s.upgradeAvailable).toBe(true);
    expect(s.releaseNotes).toContain("Checked on demand.");
    expect(s.publishedAt).toBe("2026-10-14T08:00:00Z");
    expect(Date.now() - Date.parse(s.checkedAt ?? "")).toBeLessThan(60_000);

    const rows = await audits(reader.actorId);
    expect(rows.at(-1)).toEqual({ succeeded: true, summary: "newest release v99.1.0" });
  });

  it("notes from the manifests whether the release changes the cloud setup (#817)", async () => {
    await lastCheck(40, "0.0.1");
    const gh = github(RELEASE);
    const raised = manifests(manifest(CAELO_VERSION, 6), manifest("99.1.0", 7));
    await checkReleasesNow({
      registry,
      adapter,
      ctx: reader,
      fetchImpl: gh.fetchImpl,
      readManifest: raised,
      provider: "gcp",
    });
    expect((await status()).infraChange).toBe(true);

    // Same contract: the in-admin upgrader installs it.
    await lastCheck(40, "0.0.1");
    await checkReleasesNow({
      registry,
      adapter,
      ctx: reader,
      fetchImpl: gh.fetchImpl,
      readManifest: manifests(manifest(CAELO_VERSION, 6), manifest("99.1.0", 6)),
      provider: "gcp",
    });
    expect((await status()).infraChange).toBe(false);

    // A self-hosted install has no cloud setup to change.
    await lastCheck(40, "0.0.1");
    await checkReleasesNow({
      registry,
      adapter,
      ctx: reader,
      fetchImpl: gh.fetchImpl,
      readManifest: raised,
      provider: "self-hosted",
    });
    expect((await status()).infraChange).toBe(false);

    // No manifest: not known; the upgrader job decides.
    await lastCheck(40, "0.0.1");
    await checkReleasesNow({ registry, adapter, ctx: reader, fetchImpl: gh.fetchImpl, ...ROUTE });
    expect((await status()).infraChange).toBeNull();
  });

  it("#868: stores the release manifest's owner action for the page", async () => {
    await lastCheck(40, "0.0.1");
    const gh = github(RELEASE);
    await checkReleasesNow({
      registry,
      adapter,
      ctx: reader,
      fetchImpl: gh.fetchImpl,
      readManifest: manifests(manifest(CAELO_VERSION, 6), {
        ...manifest("99.1.0", 6),
        ownerAction: "Re-enter the SMTP password in Settings → Email.",
      }),
      provider: "gcp",
    });
    expect((await status()).ownerAction).toBe("Re-enter the SMTP password in Settings → Email.");

    // A release without one (or without a readable manifest): none.
    await lastCheck(40, "0.0.1");
    await checkReleasesNow({ registry, adapter, ctx: reader, fetchImpl: gh.fetchImpl, ...ROUTE });
    expect((await status()).ownerAction).toBeNull();
  });

  it("#2021: a failed check keeps the release an earlier check found, and says when and why it failed", async () => {
    // 40 minutes ago a check found a newer release; now GitHub refuses.
    await lastCheck(40, "99.0.0");
    const gh = github(LIMITED);
    const r = await checkReleasesNow({
      registry,
      adapter,
      ctx: reader,
      fetchImpl: gh.fetchImpl,
      ...ROUTE,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.kind).toBe("check_failed");
    expect(r.message).toContain("GitHub is limiting how often");

    const s = await status();
    // The update stays on offer: one refused request does not take it away.
    expect(s.latestVersion).toBe("99.0.0");
    expect(s.upgradeAvailable).toBe(true);
    expect(s.checkFailure?.problem).toBe("rate_limited");
    expect(s.checkFailure?.message).toContain("GitHub is limiting how often");
    // The attempt is new, the list as old as the check that read it.
    expect(Date.now() - Date.parse(s.checkedAt ?? "")).toBeLessThan(60_000);
    expect(Date.now() - Date.parse(s.checkFailure?.at ?? "")).toBeLessThan(60_000);
    expect(Date.now() - Date.parse(s.listedAt ?? "")).toBeGreaterThan(39 * 60_000);
    const rows = await audits(reader.actorId);
    expect(rows.at(-1)?.summary).toContain("check failed (rate_limited)");
  });

  it("#2021: the next check that gets an answer clears the failure", async () => {
    await lastCheck(40, "99.0.0");
    const failed = await checkReleasesNow({
      registry,
      adapter,
      ctx: reader,
      fetchImpl: github(LIMITED).fetchImpl,
      ...ROUTE,
    });
    expect(failed.ok).toBe(false);
    // Past the cooldown.
    await admin(
      (tx) => tx`
        UPDATE release_check_cache
           SET fetched_at = fetched_at - interval '5 minutes',
               failed_at = failed_at - interval '5 minutes'
         WHERE id = 1`,
    );
    expect((await status()).checkFailure).not.toBeNull();

    const r = await checkReleasesNow({
      registry,
      adapter,
      ctx: reader,
      fetchImpl: github(RELEASE).fetchImpl,
      ...ROUTE,
    });
    expect(r).toEqual({ ok: true, latestVersion: "99.1.0", source: "github" });
    const s = await status();
    expect(s.latestVersion).toBe("99.1.0");
    expect(s.checkFailure).toBeNull();
    expect(Date.now() - Date.parse(s.listedAt ?? "")).toBeLessThan(60_000);
  });

  it("#2021: when GitHub refuses this server, the registry's release list answers the check", async () => {
    // 40 minutes ago a check found v99.0.0; since then v99.2.0 came out.
    await lastCheck(40, "99.0.0");
    const gh = github(LIMITED);
    let listReads = 0;
    const r = await checkReleasesNow({
      registry,
      adapter,
      ctx: reader,
      fetchImpl: gh.fetchImpl,
      readReleaseList: async () => {
        listReads += 1;
        return {
          ok: true,
          releases: [
            {
              version: "99.2.0",
              publishedAt: "2026-12-16T12:00:00Z",
              url: "https://github.com/caelo-cms/caelo-cms/releases/tag/v99.2.0",
              notes: "### Fixes",
            },
            { version: "99.0.0", publishedAt: "2026-12-10T12:00:00Z", url: null, notes: null },
          ],
        };
      },
      ...ROUTE,
    });
    expect(r).toEqual({ ok: true, latestVersion: "99.2.0", source: "registry" });
    expect(gh.calls()).toBe(1);
    expect(listReads).toBe(1);

    const s = await status();
    // An answered check: the newer release is on offer and nothing failed.
    expect(s.latestVersion).toBe("99.2.0");
    expect(s.upgradeAvailable).toBe(true);
    expect(s.releaseNotes).toBe("### Fixes");
    expect(s.checkFailure).toBeNull();
    expect(Date.now() - Date.parse(s.listedAt ?? "")).toBeLessThan(60_000);
    // The scheduler's list (#1910) comes from the same answer.
    const [row] = await admin<{ recent: { version: string; publishedAt: string | null }[] }[]>(
      (tx) => tx`SELECT recent_releases AS recent FROM release_check_cache WHERE id = 1`,
    );
    expect(row?.recent).toEqual([
      { version: "99.2.0", publishedAt: "2026-12-16T12:00:00Z" },
      { version: "99.0.0", publishedAt: "2026-12-10T12:00:00Z" },
    ]);
    const rows = await audits(reader.actorId);
    expect(rows.at(-1)?.succeeded).toBe(true);
    expect(rows.at(-1)?.summary).toContain("from the registry's release list");
  });

  it("#2021: a registry list older than the release the install knows is no answer", async () => {
    // GitHub named v99.3.0 forty minutes ago. Now GitHub refuses, and the
    // registry still serves the list from before that release.
    await lastCheck(40, "99.3.0");
    const r = await checkReleasesNow({
      registry,
      adapter,
      ctx: reader,
      fetchImpl: github(LIMITED).fetchImpl,
      readReleaseList: async () => ({
        ok: true,
        releases: [
          { version: "99.2.0", publishedAt: "2026-12-16T12:00:00Z", url: null, notes: "### Old" },
          { version: "99.0.0", publishedAt: "2026-12-10T12:00:00Z", url: null, notes: null },
        ],
      }),
      ...ROUTE,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.kind).toBe("check_failed");
    expect(r.message).toContain("GitHub is limiting how often");
    expect(r.message).toContain(
      "names v99.2.0 as the newest release, older than v99.3.0, which this install already knows",
    );

    const s = await status();
    // The update the install knew stays on offer; the check counts as failed.
    expect(s.latestVersion).toBe("99.3.0");
    expect(s.upgradeAvailable).toBe(true);
    expect(s.releaseNotes).not.toBe("### Old");
    expect(s.checkFailure?.problem).toBe("rate_limited");
    expect(s.checkFailure?.message).toContain("older than v99.3.0");
    expect(Date.now() - Date.parse(s.listedAt ?? "")).toBeGreaterThan(39 * 60_000);
    const rows = await audits(reader.actorId);
    expect(rows.at(-1)?.summary).toContain("check failed (rate_limited)");
  });

  it("#2021: a registry list naming the release the install knows is an answer", async () => {
    await lastCheck(40, "99.2.0");
    const r = await checkReleasesNow({
      registry,
      adapter,
      ctx: reader,
      fetchImpl: github(LIMITED).fetchImpl,
      readReleaseList: async () => ({
        ok: true,
        releases: [
          { version: "99.2.0", publishedAt: "2026-12-16T12:00:00Z", url: null, notes: null },
        ],
      }),
      ...ROUTE,
    });
    expect(r).toEqual({ ok: true, latestVersion: "99.2.0", source: "registry" });
    const s = await status();
    expect(s.checkFailure).toBeNull();
    expect(Date.now() - Date.parse(s.listedAt ?? "")).toBeLessThan(60_000);
  });

  it("#2021: when neither GitHub nor the registry's list answers, the check fails and keeps the release", async () => {
    await lastCheck(40, "99.0.0");
    const r = await checkReleasesNow({
      registry,
      adapter,
      ctx: reader,
      fetchImpl: github(LIMITED).fetchImpl,
      readReleaseList: async () => ({ ok: false, message: "registry unreachable: timed out" }),
      ...ROUTE,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.kind).toBe("check_failed");
    expect(r.message).toContain("GitHub is limiting how often");
    expect(r.message).toContain("Caelo's own release list could not be read either");
    const s = await status();
    expect(s.latestVersion).toBe("99.0.0");
    expect(s.checkFailure?.problem).toBe("rate_limited");
    expect(s.checkFailure?.message).toContain("registry unreachable");
  });

  it("#2021: a check that fails before any got an answer knows no release, and says why", async () => {
    await lastCheck(40, null);
    const r = await checkReleasesNow({
      registry,
      adapter,
      ctx: reader,
      fetchImpl: github(LIMITED).fetchImpl,
      ...ROUTE,
    });
    expect(r.ok).toBe(false);
    const s = await status();
    expect(s.latestVersion).toBeNull();
    expect(s.upgradeAvailable).toBe(false);
    expect(s.listedAt).toBeNull();
    expect(s.checkedAt).not.toBeNull();
    expect(s.checkFailure?.problem).toBe("rate_limited");
  });

  it("#2021: a failure an older release's answered check left behind is not the last check's", async () => {
    // What a release before this one writes when its check gets an answer
    // after a failure of this one: the release and fetched_at, nothing else.
    await lastCheck(40, "99.0.0");
    await admin(
      (tx) => tx`
        UPDATE release_check_cache
           SET failed_at = now() - interval '30 minutes', failed_problem = 'unreachable',
               failed_message = 'Could not reach GitHub from this server.',
               latest_version = '99.2.0', fetched_at = now() - interval '10 minutes'
         WHERE id = 1`,
    );
    const s = await status();
    expect(s.latestVersion).toBe("99.2.0");
    expect(s.checkFailure).toBeNull();
    // Read by that check: ten minutes ago, not forty.
    const listedAgo = Date.now() - Date.parse(s.listedAt ?? "");
    expect(listedAgo).toBeGreaterThan(9 * 60_000);
    expect(listedAgo).toBeLessThan(20 * 60_000);
  });

  it("refuses within a minute of the last check without asking GitHub", async () => {
    await lastCheck(0.5, "99.0.0");
    const gh = github(RELEASE);
    const r = await checkReleasesNow({
      registry,
      adapter,
      ctx: reader,
      fetchImpl: gh.fetchImpl,
      ...ROUTE,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.kind).toBe("cooldown");
    expect(r.message).toContain("less than a minute ago");
    expect(gh.calls()).toBe(0);
    expect((await status()).latestVersion).toBe("99.0.0");
  });

  it("the op refuses a write inside the cooldown (a racing second click)", async () => {
    await lastCheck(0.5, "99.0.0");
    const r = await execute(registry, adapter, reader, "platform_updates.check_now", {
      outcome: {
        reached: true,
        githubFailure: null,
        latestVersion: "99.9.9",
        releaseUrl: null,
        releaseNotes: null,
        publishedAt: null,
        recentReleases: [{ version: "99.9.9", publishedAt: null }],
        infraChange: null,
        ownerAction: null,
        plugins: null,
      },
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.kind).toBe("RateLimited");
    const retry = (r.error as { retryAfterMs?: number }).retryAfterMs ?? 0;
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(60_000);
    expect((await status()).latestVersion).toBe("99.0.0");
    expect((await audits(reader.actorId)).at(-1)?.succeeded).toBe(false);
  });

  it("is not open to the AI", async () => {
    await lastCheck(40);
    const r = await execute(registry, adapter, AI, "platform_updates.check_now", {
      outcome: { reached: false, problem: "unreachable", message: "x" },
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.kind).toBe("ActorScopeRejected");
  });

  it("refuses (and audits) a human without settings.read", async () => {
    await lastCheck(40, "99.0.0");
    const gh = github(RELEASE);
    const r = await checkReleasesNow({
      registry,
      adapter,
      ctx: nobody,
      fetchImpl: gh.fetchImpl,
      ...ROUTE,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.message).toContain("permission_denied");
    expect((await status()).latestVersion).toBe("99.0.0");
    const rows = await audits(nobody.actorId);
    expect(rows.at(-1)?.succeeded).toBe(false);
  });
});
