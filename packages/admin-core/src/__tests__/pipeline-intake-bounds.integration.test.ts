// SPDX-License-Identifier: MPL-2.0

/**
 * perf/stage-cloud-bounds — what the overlapping stream and intake of the
 * Stage pipeline (coordinator.ts) still hold to, through `deploy.trigger`
 * with the real shard in this process and a store whose calls the test
 * slows or fails:
 *
 * - the chunks the intake holds stay bounded when the statement groups are
 *   slower than the intake: a group runs beside the intake, never a queue
 *   of them (each would keep its chunk's pack index and attachments);
 * - a chunk input whose write fails ends the Stage at once with that
 *   failure, also when the stream waits for the intake to make room: the
 *   chunk's shard would otherwise wait out its input wait (ten minutes);
 * - chunks take their intake bytes in the order the intake takes them in,
 *   whichever result comes back first: a later chunk holding the bytes an
 *   earlier one waits for, while the intake waits for the earlier one,
 *   would stop the Stage for good.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { resetPluginHost } from "@caelo-cms/plugin-host";
import { setIntakeBytesForTests } from "../stage/pipeline/coordinator.js";
import { inProcessLauncher } from "../stage/pipeline/launcher.js";
import { setInstallPipelineBackendForTests } from "../stage/pipeline/stage-build.js";
import { DirectoryStore, type PipelineStore } from "../stage/pipeline/store.js";
import { OracleSite } from "./fixtures/incremental-oracle.js";

const PFX = `t-intake-${Date.now().toString(36)}`;

let site: OracleSite;
const envBefore: Record<string, string | undefined> = {};

/** What the test does to the store's calls; null: nothing. */
let hooks: {
  readonly onPut?: (key: string) => Promise<void> | void;
  readonly onStat?: (key: string) => Promise<void> | void;
  readonly onRange?: (key: string) => void;
  readonly beforeDelete?: (keys: readonly string[]) => Promise<void>;
} | null = null;

/** The site's pipeline store, with the test's hooks in front of it. */
function hookedStore(inner: PipelineStore): PipelineStore {
  return {
    put: async (key, body) => {
      await hooks?.onPut?.(key);
      await inner.put(key, body);
    },
    get: (key) => inner.get(key),
    stat: async (key) => {
      await hooks?.onStat?.(key);
      return inner.stat(key);
    },
    getRange: async (key, start, length) => {
      hooks?.onRange?.(key);
      return inner.getRange(key, start, length);
    },
    delete: async (keys) => {
      await hooks?.beforeDelete?.(keys);
      await inner.delete(keys);
    },
    deletePrefix: (prefix) => inner.deletePrefix(prefix),
    readUrl: (key) => inner.readUrl(key),
    writeUrl: (key) => inner.writeUrl(key),
  };
}

/** The site's pipeline store on disk. */
const storeRoot = (): string => join(site.root, "output/staging/pipeline");

beforeAll(async () => {
  resetPluginHost();
  for (const [name, value] of [
    ["CAELO_STAGE_PIPELINE", "1"],
    // A chunk a page: more chunks than the read-ahead window (4 with one shard).
    ["CAELO_PIPELINE_CHUNK_PAGES", "1"],
    ["CAELO_STAGE_SAMPLE_PAGES", "0"],
  ] as const) {
    envBefore[name] = process.env[name];
    process.env[name] = value;
  }
  site = await OracleSite.open(PFX);
  setInstallPipelineBackendForTests({
    kind: "job",
    backend: {
      store: hookedStore(new DirectoryStore(storeRoot())),
      launcher: inProcessLauncher,
    },
  });
  await site.seed();
}, 240_000);

afterAll(async () => {
  setInstallPipelineBackendForTests(null);
  for (const [name, value] of Object.entries(envBefore)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await site.close();
});

describe("perf/stage-cloud-bounds — the pipeline's overlapping intake", () => {
  it("holds a bounded number of chunks while the statement groups are slow", async () => {
    // A chunk's pack is read when the intake picks it up; its objects are
    // deleted at the end of its statement group. With each group slowed,
    // an intake that queued them would read every pack ahead.
    let read = 0;
    let committed = 0;
    let mostHeld = 0;
    hooks = {
      onRange: (key) => {
        if (!key.endsWith(".pack")) return;
        read += 1;
        mostHeld = Math.max(mostHeld, read - committed);
      },
      beforeDelete: async (keys) => {
        if (!keys.some((k) => k.endsWith(".pack"))) return;
        await new Promise((r) => setTimeout(r, 400));
        committed += 1;
      },
    };
    try {
      await site.stage();
    } finally {
      hooks = null;
    }
    expect(committed).toBeGreaterThan(6);
    // Two read ahead, one taken in, one whose group runs.
    expect(mostHeld).toBeLessThanOrEqual(4);
  }, 240_000);

  it("ends the Stage at once when a chunk input's write fails, also while the stream waits for room", async () => {
    await site.body(site.ids.about as string, "About, before a failing write", null);
    // The first chunk's head never arrives: its shard waits for it, no
    // result comes, and the stream fills the window and waits for room
    // before the write fails.
    hooks = {
      onPut: async (key) => {
        if (!/\/in\/chunks\/0\.json$/.test(key)) return;
        await new Promise((r) => setTimeout(r, 2000));
        throw new Error("the bucket refused chunk 0's head");
      },
    };
    const at = Date.now();
    const failed = await site.stage({ rebuildAll: { reason: "every page, many chunks" } }).then(
      () => null,
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    hooks = null;
    expect(failed).toContain("the bucket refused chunk 0's head");
    // Far inside the shard's input wait (ten minutes).
    expect(Date.now() - at).toBeLessThan(120_000);
  }, 240_000);
  it("takes the chunks' bytes in the order it takes them in, whichever result comes back first", async () => {
    await site.body(site.ids.about as string, "About, before a tight budget", null);
    // A budget no two chunks fit in: each chunk is taken in alone. Every
    // other result read is slow, so of two chunks picked up together the
    // later one's result is back first.
    setIntakeBytesForTests(1);
    let results = 0;
    hooks = {
      onStat: async (key) => {
        if (!key.endsWith(".result.json")) return;
        results += 1;
        if (results % 2 === 1) await new Promise((r) => setTimeout(r, 300));
      },
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        site.stage({ rebuildAll: { reason: "every page, many chunks" } }).then(() => "staged"),
        new Promise<string>((done) => {
          timer = setTimeout(() => done("the intake stopped waiting for bytes"), 120_000);
        }),
      ]);
      expect(outcome).toBe("staged");
    } finally {
      clearTimeout(timer);
      hooks = null;
      setIntakeBytesForTests(null);
    }
    expect(results).toBeGreaterThan(6);
  }, 240_000);

  // Codex on #2059: a Stage that renders only sampled pages wrote their
  // entries to the spill and never read it back, so nothing waited for those
  // puts: one that ended after the run's prefix was deleted stayed behind.
  it("leaves nothing of its run behind when its spill's puts end late", async () => {
    await site.stage();
    const before = process.env.CAELO_STAGE_SAMPLE_PAGES;
    process.env.CAELO_STAGE_SAMPLE_PAGES = "3";
    let spilled = 0;
    hooks = {
      onPut: async (key) => {
        if (!key.includes("/own/entries/")) return;
        spilled += 1;
        // Longer than the rest of the Stage after its chunks.
        await new Promise((r) => setTimeout(r, 3000));
      },
    };
    try {
      // Nothing changed: the Stage renders its sampled pages alone.
      await site.stage();
    } finally {
      hooks = null;
      process.env.CAELO_STAGE_SAMPLE_PAGES = before;
    }
    await new Promise((r) => setTimeout(r, 3500));
    const left = [...new Bun.Glob("runs/*/own/**").scanSync({ cwd: storeRoot() })];
    expect(left).toEqual([]);
  }, 240_000);
});
