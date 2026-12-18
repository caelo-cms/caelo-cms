// SPDX-License-Identifier: MPL-2.0

/**
 * Codex review of #2055 — the key groups a committed generation no longer
 * names go with its commit, not with the collection after it.
 *
 * `deploy.finish_trigger` releases the staging publication in the
 * transaction that commits the record, and the collection of what the
 * commit superseded runs after it, beside the next Stage. A group the next
 * Stage takes from the record (its keys are the ones it needs again) is
 * not stored anew; deleted by the earlier Stage's collection, it would
 * leave the new record naming a group with no keys, and a change to one of
 * its keys would no longer reach the pages that read it.
 *
 * Here the first Stage's collection waits at its start while a second
 * Stage plans, builds and commits: the second takes back the menu the
 * first one left, so it needs the groups the first one retired.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { resetPluginHost } from "@caelo-cms/plugin-host";
import { inProcessLauncher } from "../stage/pipeline/launcher.js";
import { setBeforeCollectionForTests } from "../stage/pipeline/record-commit.js";
import { setInstallPipelineBackendForTests } from "../stage/pipeline/stage-build.js";
import { DirectoryStore } from "../stage/pipeline/store.js";
import { OracleSite } from "./fixtures/incremental-oracle.js";

const PFX = `t-groups-${Date.now().toString(36)}`;

let site: OracleSite;
const envBefore: Record<string, string | undefined> = {};

beforeAll(async () => {
  resetPluginHost();
  for (const [name, value] of [
    ["CAELO_STAGE_PIPELINE", "1"],
    ["CAELO_STAGE_SAMPLE_PAGES", "0"],
  ] as const) {
    envBefore[name] = process.env[name];
    process.env[name] = value;
  }
  site = await OracleSite.open(PFX);
  setInstallPipelineBackendForTests({
    kind: "job",
    backend: {
      store: new DirectoryStore(join(site.root, "output/staging/pipeline")),
      launcher: inProcessLauncher,
    },
  });
  await site.seed();
}, 240_000);

afterAll(async () => {
  setBeforeCollectionForTests(null);
  setInstallPipelineBackendForTests(null);
  for (const [name, value] of Object.entries(envBefore)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await site.close();
});

/** The key groups the committed record's built pages name. */
async function namedGroups(): Promise<Set<string>> {
  const named = new Set<string>();
  for (const row of (await site.pipelineRecordRows()).values()) {
    if (row.built && row.keyGroup !== null) named.add(row.keyGroup);
  }
  return named;
}

/** The key groups the committed record's pages name that Postgres does not hold with their keys. */
async function missingGroups(): Promise<string[]> {
  const held = (await site.sql(
    (tx) => tx`SELECT g.hash FROM stage_pipeline_key_groups g
               WHERE g.target_id = ${site.stagingTargetId}::uuid
                 AND EXISTS (SELECT 1 FROM stage_pipeline_group_keys k
                             WHERE k.target_id = g.target_id AND k.hash = g.hash)`,
  )) as { hash: string }[];
  const have = new Set(held.map((r) => r.hash));
  return [...(await namedGroups())].filter((h) => !have.has(h)).sort();
}

const menu = (entries: [string, string][]) =>
  site.run("lists.upsert_many", { lists: [site.menu(entries)] });

describe("Codex review of #2055 — a Stage beside the collection before it", () => {
  it("keeps every key group its record names, and a change to the group's keys still reaches its pages", async () => {
    const home = site.ids.home as string;
    const news = site.ids.news as string;
    await site.stage();
    const before = await namedGroups();
    expect(before.size).toBeGreaterThan(0);
    expect(await missingGroups()).toEqual([]);
    const built = [...(await site.pipelineRecordRows()).values()].filter((r) => r.built).length;

    // The first Stage changes what every page reads (the menu loses an
    // entry): the group of the old menu's keys is named by no page.
    await menu([["Home", home]]);
    let collecting: () => void = () => undefined;
    const reached = new Promise<void>((done) => {
      collecting = done;
    });
    let resume: () => void = () => undefined;
    const resumed = new Promise<void>((done) => {
      resume = done;
    });
    // Its collection waits at its start, once: the commit is in, and the
    // staging publication is free.
    setBeforeCollectionForTests(async () => {
      setBeforeCollectionForTests(null);
      collecting();
      await resumed;
    });
    const first = site.stage();
    try {
      await reached;
      expect([...(await namedGroups())].filter((h) => before.has(h))).toEqual([]);
      // The second Stage takes the old menu back: its pages read the keys
      // of the group the first one retired.
      await menu([
        ["Home", home],
        ["News", news],
      ]);
      // Where the first one's retired group is still stored, the second
      // takes it back (it costs no key row); stored anew otherwise.
      const second = await site.stage();
      expect(second.plan.kind).toBe("incremental");
      resume();
      await first;
    } finally {
      setBeforeCollectionForTests(null);
      resume();
      await first.catch(() => undefined);
    }
    expect(await missingGroups()).toEqual([]);

    // A change to a key of the groups (the news page's path, which the
    // menu on every page links to) reaches every page that names them.
    await site.run("pages.update", { pageId: news, slug: `${PFX}-news-moved` });
    const moved = await site.stage();
    expect(moved.plan.kind === "incremental" && moved.plan.rendered).toBe(built);
  }, 300_000);
});
