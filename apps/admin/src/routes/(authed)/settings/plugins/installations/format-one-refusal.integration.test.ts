// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 (#1895) — Settings → Plugins → Installations parsed every
 * stored package manifest and failed the whole page (HTTP 500) on one it
 * could not parse. A package an older release staged may be of manifest
 * format 1, which this release no longer accepts: against a real
 * Postgres, the page now lists such a package as refused, with the
 * rebuild as the next step, next to the packages it can review.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { execute } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { getQueryContext } from "#lib/server/query.js";
import { load } from "./+page.server.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
if (!ADMIN_URL) throw new Error("ADMIN_DATABASE_URL required");

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "installations-format-one",
};
const SLUG = "t1895-installations-page";

const manifest = {
  slug: SLUG,
  version: "1.0.0",
  tier: 2,
  manifestFormat: 2,
  tables: {
    notes: {
      description: "Notes the author keeps.",
      columns: { body: "text" },
      direction: { adminOnly: { draft: true } },
    },
  },
  operations: ["ping"],
  requestedCapabilities: [],
};
const source = `export default {slug:"${SLUG}",version:"1.0.0",tier:2,operations:{ping:async()=>"pong"}};`;

/** The same package's next version as an older release staged it: manifest format 1. */
const { manifestFormat: _f, tables: _t, ...rest } = manifest;
const formatOne = {
  ...rest,
  version: "1.0.1",
  schema: {},
  adminSchema: { notes: { body: "text" } },
};
const formatOneSource = source.replace('version:"1.0.0"', 'version:"1.0.1"');

async function asSystem<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx`SELECT set_config('caelo.actor_id', ${SYSTEM.actorId}, true)`;
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await sql.end();
  }
}

async function drop(): Promise<void> {
  await asSystem(async (tx) => {
    await tx`DELETE FROM audit_events WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG}))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM plugins WHERE slug = ${SLUG}`;
  });
}

let formatOneId = "";
let reviewableId = "";

beforeAll(async () => {
  await drop();
  const { registry, adapter } = getQueryContext();
  const staged = await execute(registry, adapter, SYSTEM, "plugins.stage_installation", {
    manifest,
    source,
  });
  if (!staged.ok) throw new Error(JSON.stringify(staged.error));
  reviewableId = (staged.value as { installationId: string }).installationId;
  // Staged artifacts are immutable: the older release's format-1 package is
  // its own row (the page lists it without checking its digest).
  const rows = (await asSystem(
    (tx) => tx`INSERT INTO plugin_installation_versions
                 (plugin_id, artifact_digest, manifest_json, source_code, origin, submitted_by)
               SELECT id, ${new Bun.CryptoHasher("sha256").update(formatOneSource).digest("hex")},
                      (${JSON.stringify(formatOne)}::text)::jsonb, ${formatOneSource},
                      'external-package', ${SYSTEM.actorId}::uuid
                 FROM plugins WHERE slug = ${SLUG}
               RETURNING id::text AS id`,
  )) as unknown as { id: string }[];
  formatOneId = rows[0]?.id ?? "";
  if (!formatOneId) throw new Error("the format-1 package was not staged");
});

afterAll(drop);

describe("Settings → Plugins → Installations with a format-1 package (#1895)", () => {
  it("lists it as refused with the rebuild, and the other package as reviewable", async () => {
    const event = {
      locals: {
        ctx: SYSTEM,
        user: { permissions: new Set(["plugins.install"]) },
      },
    };
    type Version = { kind: string; id: string; slug: string; refusal?: string };
    const page = (await load(event as unknown as Parameters<typeof load>[0])) as {
      plugins: {
        slug: string;
        current: Version | null;
        waiting: Version | null;
        history: { row: Version }[];
      }[];
    };
    // #2047 — one entry per plugin: both packages are versions of it.
    const entries = page.plugins.filter((p) => p.slug === SLUG);
    expect(entries).toHaveLength(1);
    const versions = entries.flatMap((p) => [
      ...(p.current ? [p.current] : []),
      ...(p.waiting ? [p.waiting] : []),
      ...p.history.map((h) => h.row),
    ]);
    const old = versions.find((i) => i.id === formatOneId);
    expect(old).toMatchObject({ kind: "refused", slug: SLUG });
    expect(old?.refusal).toContain("built for an earlier Caelo");
    expect(old?.refusal).toContain(
      "manifest format 1: rebuild this plugin against the current @caelo-cms/plugin-sdk",
    );
    expect(old?.refusal).toContain("submit_plugin");
    expect(versions.find((i) => i.id === reviewableId)).toMatchObject({
      kind: "reviewable",
      slug: SLUG,
    });
  });
});
