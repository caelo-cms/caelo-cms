// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the admin's child shard loads its code ahead of its run
 * (launcher.ts `warm`, shard-cli.ts `--await-run`), so its 1.2 to 2.1 s of
 * loading run beside the coordinator's read and plan. A stand-in for the
 * shard's command line records how it was started and what it was handed.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childProcessLauncher } from "./launcher.js";

const dir = mkdtempSync(join(tmpdir(), "caelo-warm-shard-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/**
 * A shard command line: with `--await-run` it reads its run from stdin
 * (an empty stdin ends it with 0), else from its arguments; it writes what
 * it got to `<dir>/<pid>.json` and reports its one chunk.
 */
const CLI = join(dir, "fake-shard.ts");
writeFileSync(
  CLI,
  `import { writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
let run;
if (argv[0] === "--await-run") {
  let text = "";
  for await (const chunk of process.stdin) text += Buffer.from(chunk).toString("utf8");
  if (text.trim() === "") process.exit(0);
  run = { warm: true, ...JSON.parse(text) };
} else {
  run = { warm: false, manifest: argv[1], shard: Number(argv[3]) };
}
writeFileSync(${JSON.stringify(dir)} + "/" + process.pid + ".json", JSON.stringify(run));
process.stdout.write(JSON.stringify({ kind: "chunk", index: run.shard, ok: true, ms: 1 }) + "\\n");
`,
);

const runsSeen = () =>
  [...new Bun.Glob("*.json").scanSync({ cwd: dir })].map(
    (f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, unknown>,
  );

describe("the admin's child shard, started ahead of its run", () => {
  it("hands the run to the process started ahead, as shard 0, and starts the others as before", async () => {
    const launcher = childProcessLauncher(CLI);
    const before = runsSeen().length;
    launcher.warm?.();
    const chunks: number[] = [];
    const run = await launcher.start({
      runId: "r",
      manifestUrl: "file:///runs/r/in/manifest.json",
      shards: 2,
      signal: new AbortController().signal,
    });
    run.onChunk?.((i) => chunks.push(i));
    const ends = await run.ended;
    expect(ends).toEqual([
      { shard: 0, ok: true },
      { shard: 1, ok: true },
    ]);
    const seen = runsSeen().slice(before);
    expect(seen).toContainEqual({
      warm: true,
      manifest: "file:///runs/r/in/manifest.json",
      shard: 0,
    });
    expect(seen).toContainEqual({
      warm: false,
      manifest: "file:///runs/r/in/manifest.json",
      shard: 1,
    });
    expect(chunks.sort()).toEqual([0, 1]);
    launcher.release?.();
  });

  it("ends a process started ahead that no run took", async () => {
    const launcher = childProcessLauncher(CLI);
    const before = runsSeen().length;
    launcher.warm?.();
    launcher.release?.();
    // Its stdin ended without a run: it exits by itself, having run nothing.
    await Bun.sleep(1500);
    expect(runsSeen().length).toBe(before);
  });
});
