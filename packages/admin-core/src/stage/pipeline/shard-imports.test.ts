// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — what a shard's process loads.
 *
 * A shard has no database access: it is started without a database URL
 * (`shardEnv`), refuses to start with one (`DATABASE_ENV`), and a cloud
 * render task has no route to the database. This test pins the third
 * layer, the code: from the shard's entry point, every module it loads is
 * followed, and the only database driver among them is the one the Query
 * API's adapter imports. The generator's render code still loads that
 * adapter module through `@caelo-cms/query-api`'s entry (it takes the SQL
 * helpers from there), so the driver module is in the process; nothing in
 * a shard holds an address to open it with. A second driver, or a second
 * module that loads one, fails here.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

const REPO = resolve(import.meta.dirname, "../../../../..");

/** Module specifiers that open a database connection. */
const DRIVER =
  /^(postgres|pg|pg-pool|bun:sql|mysql2?|better-sqlite3|bun:sqlite)$|^drizzle-orm\/(?!sql$|pg-core$)[a-z0-9-]+$/;

/** The one module that may load a driver. */
const ADAPTER = "packages/query-api/src/adapter.ts";

/** Every module `entry` loads (type-only imports left out), with the bare specifiers each one imports. */
function loadedFrom(entry: string): Map<string, string[]> {
  const transpilers = {
    ts: new Bun.Transpiler({ loader: "ts" }),
    tsx: new Bun.Transpiler({ loader: "tsx" }),
    js: new Bun.Transpiler({ loader: "js" }),
  };
  const out = new Map<string, string[]>();
  const queue = [entry];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (out.has(file)) continue;
    const bare: string[] = [];
    out.set(file, bare);
    if (!/\.(ts|tsx|js|mjs)$/.test(file)) continue;
    const loader = file.endsWith(".tsx") ? "tsx" : file.endsWith(".ts") ? "ts" : "js";
    const source = readFileSync(file, "utf8").replace(/^#!.*\n/, "\n");
    for (const { path } of transpilers[loader].scanImports(source)) {
      if (/^(node:|bun:|bun$)/.test(path)) {
        bare.push(path);
        continue;
      }
      const resolved = realpathSync(Bun.resolveSync(path, dirname(file)));
      if (resolved.includes("/node_modules/")) bare.push(path);
      else queue.push(resolved);
    }
  }
  return out;
}

/**
 * A shard's entry points: the one the admin starts beside itself, and the
 * one a cloud render task runs (the same shard behind the `gs` transport).
 */
const ENTRIES = ["shard-cli.ts", "gcp/render-task.ts"] as const;

describe("what a shard loads", () => {
  it.each(ENTRIES)("%s has no database driver but the Query API adapter's", (entry) => {
    const loaded = loadedFrom(resolve(import.meta.dirname, entry));
    // The walk followed the generator's shard and its render code.
    expect(
      [...loaded.keys()].some((f) => f.endsWith("apps/static-generator/src/pipeline/shard.ts")),
    ).toBe(true);
    const drivers = [...loaded]
      .flatMap(([file, bare]) =>
        bare.filter((spec) => DRIVER.test(spec)).map((spec) => `${relative(REPO, file)}: ${spec}`),
      )
      .sort();
    expect(drivers).toEqual([`${ADAPTER}: drizzle-orm/bun-sql`]);
  });
});
