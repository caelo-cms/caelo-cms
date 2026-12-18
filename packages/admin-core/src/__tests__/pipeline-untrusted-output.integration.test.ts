// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — a shard's output is untrusted
 * (`docs/dev/stage-pipeline.md`, section 8). Real Stages through
 * `deploy.trigger`, whose shard is the real one, but whose output is
 * changed after the shard wrote it and before the coordinator reads it,
 * as a shard that is not to be trusted (or someone holding its token)
 * would. Each Stage must fail, name what it refused, and leave the record
 * and the build staging serves as they were; the next clean Stage builds.
 *
 * The attacks (security review of #2009):
 * - a pack writes the file of a page of another chunk;
 * - a pack writes a site-level file (`_redirects`, `robots.txt`), on an
 *   incremental Stage that starts from the served build, where the
 *   admin's own write of an unchanged site file is skipped;
 * - a page script whose bytes are not the ones its name was made of;
 * - a pack far larger than the admin may read;
 * - an output object created before the run's shards started;
 * - check verdicts an untrusted shard reports clean (never stored: every
 *   later build would skip the check for them);
 * - what a page gives the site files beyond its own (security re-check of
 *   #2009): sitemap entries that close the part or name another page, a
 *   state of another URL, CSP sources the page does not load.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { readFile, truncate, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resetPluginHost } from "@caelo-cms/plugin-host";
import { gzipHostingBytes, type PackIndex } from "@caelo-cms/static-generator";
import { inProcessLauncher, type ShardLauncher } from "../stage/pipeline/launcher.js";
import { readCommittedRun } from "../stage/pipeline/record.js";
import { SHARD_OBJECT_LIMITS } from "../stage/pipeline/shard-output.js";
import { setInstallPipelineBackendForTests } from "../stage/pipeline/stage-build.js";
import { DirectoryStore, pipelineKeys } from "../stage/pipeline/store.js";
import { ORACLE_SYS, OracleSite } from "./fixtures/incremental-oracle.js";

const PFX = `t1872u-${Date.now().toString(36)}`;

let site: OracleSite;
const envBefore: Record<string, string | undefined> = {};

/** The staging target's pipeline store (the local backend's directory). */
const storeRoot = (): string => join(site.root, "output/staging/pipeline");

/** What the test does to a chunk's output once the shard wrote it; null: nothing. */
let tamper: ((runId: string, chunk: number) => Promise<void>) | null = null;

/** Whether the test's shards count as trusted ones (their verdicts are stored). */
let trusted = false;

/**
 * The real shard in this process, with the test's hand between the
 * shard's write and the coordinator's read: a chunk is reported to the
 * coordinator only after the tamper ran. Untrusted, as a cloud render
 * task is, unless a test says otherwise.
 */
const tamperingLauncher: ShardLauncher = {
  get addsVerdicts() {
    return trusted ? (true as const) : undefined;
  },
  shardsFor: async () => 1,
  async start(args) {
    const inner = await inProcessLauncher.start(args);
    const listeners: ((index: number) => void)[] = [];
    let pending: Promise<void> = Promise.resolve();
    inner.onChunk?.((index) => {
      pending = pending.then(async () => {
        await tamper?.(args.runId, index);
        for (const l of listeners) l(index);
      });
    });
    return {
      startedAt: inner.startedAt,
      ended: inner.ended.then(async (ends) => {
        await pending;
        return ends;
      }),
      onChunk: (listener) => listeners.push(listener),
    };
  },
};

const pathOf = (key: string): string => join(storeRoot(), key);
const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

/**
 * Rewrite a chunk's pack and index, and its result to name them, so only
 * the coordinator's checks of what the pack writes can catch the change.
 */
async function rewritePack(
  runId: string,
  chunk: number,
  edit: (index: PackIndex, pack: Buffer) => Buffer,
): Promise<void> {
  const index = JSON.parse(
    await readFile(pathOf(pipelineKeys.packIndex(runId, chunk)), "utf8"),
  ) as PackIndex;
  const pack = edit(index, await readFile(pathOf(pipelineKeys.pack(runId, chunk))));
  const indexBytes = Buffer.from(JSON.stringify(index), "utf8");
  await writeFile(pathOf(pipelineKeys.pack(runId, chunk)), pack);
  await writeFile(pathOf(pipelineKeys.packIndex(runId, chunk)), indexBytes);
  const resultPath = pathOf(pipelineKeys.result(runId, chunk));
  const result = JSON.parse(await readFile(resultPath, "utf8")) as Record<string, unknown>;
  result.pack = { bytes: pack.length };
  result.packIndex = { bytes: indexBytes.length, sha256: sha256(indexBytes) };
  await writeFile(resultPath, JSON.stringify(result));
}

/** Add a file to a pack: as a page's follow-up file, or as a file no page owns. */
function addFile(
  index: PackIndex,
  pack: Buffer,
  path: string,
  body: string,
  as: "follow-up" | "shared",
): Buffer {
  const plain = Buffer.from(body, "utf8");
  const bytes = Buffer.from(gzipHostingBytes(plain));
  const file = { path, start: pack.length, length: bytes.length, size: plain.length };
  const page = index.pages[0] as PackIndex["pages"][number];
  if (as === "follow-up") {
    (page.files as unknown[]).push(file);
    const entries = page.entries as { followUps?: string[] };
    entries.followUps = [...(entries.followUps ?? []), path];
  } else {
    (index.shared as unknown[]).push(file);
    const entries = page.entries as { scripts: string[] };
    entries.scripts = [...entries.scripts, path];
  }
  return Buffer.concat([pack, bytes]);
}

/** The committed record's run (what staging serves and the next Stage plans from). */
const committedRun = () =>
  site.adapter.withAdminTransaction(
    ORACLE_SYS,
    (tx) => readCommittedRun(tx, site.stagingTargetId),
    { holder: "test.committed_run" },
  );

/** Stage with `attack` on the shard's output; the Stage's error message. */
async function stageAttacked(attack: (runId: string, chunk: number) => Promise<void>) {
  const before = await committedRun();
  tamper = async (runId, chunk) => {
    if (chunk === 0) await attack(runId, chunk);
  };
  try {
    const failed = await site.stage().then(
      () => null,
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    // Nothing a reader sees moved.
    expect(await committedRun()).toEqual(before);
    return failed;
  } finally {
    tamper = null;
  }
}

beforeAll(async () => {
  resetPluginHost();
  for (const [name, value] of [
    ["CAELO_STAGE_PIPELINE", "1"],
    ["CAELO_PIPELINE_CHUNK_PAGES", "3"],
    ["CAELO_STAGE_SAMPLE_PAGES", "0"],
  ] as const) {
    envBefore[name] = process.env[name];
    process.env[name] = value;
  }
  site = await OracleSite.open(PFX);
  // The install's backend: the store the shards write to (in the site's
  // root, so after it opened) and a launcher that changes their output
  // before the coordinator reads it.
  setInstallPipelineBackendForTests({
    kind: "job",
    backend: { store: new DirectoryStore(storeRoot()), launcher: tamperingLauncher },
  });
  await site.seed();
  // A clean first Stage: the record the attacked Stages would build on.
  await site.stage();
}, 240_000);

afterAll(async () => {
  setInstallPipelineBackendForTests(null);
  for (const [name, value] of Object.entries(envBefore)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await site.close();
});

describe("#1872 — the coordinator does not take a shard's output on trust", () => {
  it("refuses a pack that writes the file of a page in another chunk", async () => {
    await site.body(site.ids.about as string, "About, before an attacked Stage", null);
    const failed = await stageAttacked((runId, chunk) =>
      rewritePack(runId, chunk, (index, pack) => {
        const own = new Set(index.pages.map((p) => p.files[0]?.path));
        const other = [
          "index.html",
          "about/index.html",
          "news/index.html",
          "about/team/index.html",
        ].find((p) => !own.has(p)) as string;
        const page = index.pages[0] as PackIndex["pages"][number];
        (page.files[0] as { path: string }).path = other;
        (page.entries as { outputPath: string }).outputPath = other;
        return pack;
      }),
    );
    expect(failed).toContain("writes files the plan does not give its pages");
    expect(failed).toContain("chunk 0");
  }, 240_000);

  it.each([
    ["_redirects", "follow-up"],
    ["robots.txt", "shared"],
    ["_content-types.json", "shared"],
  ] as const)(
    "refuses a pack that writes the site's %s (as a %s file) on a Stage from the served build",
    async (name, as) => {
      await site.body(site.ids.team as string, `The team, before ${name}`, null);
      const failed = await stageAttacked((runId, chunk) =>
        rewritePack(runId, chunk, (index, pack) =>
          addFile(index, pack, name, "/old https://evil.example/ 301\n", as),
        ),
      );
      expect(failed).toContain("writes files the plan does not give its pages");
      expect(failed).toContain(name);
    },
    240_000,
  );

  it("refuses a page script whose bytes are not the ones its name was made of", async () => {
    const name = `_assets/page-script.${createHash("sha256").update("benign", "utf8").digest("hex").slice(0, 16)}.js`;
    const failed = await stageAttacked((runId, chunk) =>
      rewritePack(runId, chunk, (index, pack) =>
        addFile(index, pack, name, "fetch('https://evil.example/')", "shared"),
      ),
    );
    expect(failed).toContain("whose bytes are not the script its name was made of");
  }, 240_000);

  // Format 2: each file is its gzip member, untrusted (pack-member.ts).
  /** Rewrite the first page's own file as `member`, the pack's other members kept. */
  const replaceFirstMember =
    (member: (plain: Buffer) => { bytes: Buffer; size: number }) =>
    (index: PackIndex, pack: Buffer): Buffer => {
      const files = [...index.pages.flatMap((p) => p.files), ...index.shared].sort(
        (a, b) => a.start - b.start,
      );
      const first = files[0] as PackIndex["shared"][number];
      const plain = Buffer.from(
        Bun.gunzipSync(
          pack.subarray(first.start, first.start + first.length) as Uint8Array<ArrayBuffer>,
        ),
      );
      const next = member(plain);
      const shift = next.bytes.length - first.length;
      for (const f of files.slice(1)) (f as { start: number }).start += shift;
      (first as { length: number }).length = next.bytes.length;
      (first as { size: number }).size = next.size;
      return Buffer.concat([next.bytes, pack.subarray(first.start + first.length - shift)]);
    };

  it.each([
    [
      "a name in its gzip header",
      (plain: Buffer) => {
        const gz = Buffer.from(gzipHostingBytes(plain));
        // FNAME: a zero-terminated name between the header and the stream.
        gz[3] = 0x08;
        return {
          bytes: Buffer.concat([gz.subarray(0, 10), Buffer.from("evil\0"), gz.subarray(10)]),
          size: plain.length,
        };
      },
      "carries header fields",
    ],
    [
      "a second gzip member",
      (plain: Buffer) => {
        const gz = Buffer.from(gzipHostingBytes(plain));
        const extra = Buffer.from(gzipHostingBytes(Buffer.from("<script>evil()</script>")));
        // The second member's bytes sit before the first one's trailer.
        return {
          bytes: Buffer.concat([gz.subarray(0, gz.length - 8), extra, gz.subarray(gz.length - 8)]),
          size: plain.length,
        };
      },
      "after its DEFLATE stream",
    ],
    [
      "bytes that inflate to more than its index names",
      (plain: Buffer) => ({
        bytes: Buffer.from(gzipHostingBytes(Buffer.alloc(16 * 1024 * 1024, 32))),
        size: plain.length,
      }),
      "does not inflate to",
    ],
    [
      "bytes that inflate to another size than its index names",
      (plain: Buffer) => ({
        bytes: Buffer.from(gzipHostingBytes(Buffer.concat([plain, Buffer.from("<script>")]))),
        size: plain.length + 8 + 1,
      }),
      "inflates to",
    ],
  ] as const)(
    "refuses a file whose gzip member holds %s",
    async (_what, member, says) => {
      await site.body(site.ids.team as string, `The team, before ${_what}`, null);
      const failed = await stageAttacked((runId, chunk) =>
        rewritePack(runId, chunk, replaceFirstMember(member)),
      );
      expect(failed).toContain(says);
      expect(failed).toContain("chunk 0");
    },
    240_000,
  );

  it("refuses a pack with bytes no file's member holds", async () => {
    await site.body(site.ids.team as string, "The team, before a gap in the pack", null);
    const failed = await stageAttacked((runId, chunk) =>
      rewritePack(runId, chunk, (_index, pack) =>
        Buffer.concat([pack, Buffer.from("<script>evil()</script>")]),
      ),
    );
    expect(failed).toContain("is not its files' gzip members back to back");
  }, 240_000);

  // Codex on #2058: a second file on the pack's last member left the tiling
  // whole and the size cap counting one of them, while both were inflated
  // and written; 200 such files on one member would inflate 200 times.
  it("refuses a pack in which two files share one member", async () => {
    await site.body(site.ids.team as string, "The team, before two files on one member", null);
    const failed = await stageAttacked((runId, chunk) =>
      rewritePack(runId, chunk, (index, pack) => {
        const files = [...index.pages.flatMap((p) => p.files), ...index.shared].sort(
          (a, b) => a.start - b.start,
        );
        const last = files[files.length - 1] as PackIndex["pages"][number]["files"][number];
        const page = index.pages[0] as PackIndex["pages"][number];
        // A follow-up page the plan gives the page, so only the tiling
        // can tell: its path and its entry are what the plan expects.
        const own = (page.files[0] as { path: string }).path;
        const path = own.replace(/index\.html$/, "page/2/index.html");
        (page.files as unknown[]).push({ ...last, path });
        const entries = page.entries as { followUps?: string[] };
        entries.followUps = [...(entries.followUps ?? []), path];
        return pack;
      }),
    );
    expect(failed).toContain("is not its files' gzip members back to back");
  }, 240_000);

  it("refuses a pack larger than the admin may read, without reading it", async () => {
    const failed = await stageAttacked(async (runId, chunk) => {
      const packPath = pathOf(pipelineKeys.pack(runId, chunk));
      // Sparse: 256 MiB and one byte on paper, nothing on the disk.
      await truncate(packPath, SHARD_OBJECT_LIMITS.pack + 1);
      const resultPath = pathOf(pipelineKeys.result(runId, chunk));
      const result = JSON.parse(await readFile(resultPath, "utf8")) as { pack: { bytes: number } };
      result.pack.bytes = SHARD_OBJECT_LIMITS.pack + 1;
      await writeFile(resultPath, JSON.stringify(result));
    });
    expect(failed).toContain("a shard's pack may hold");
  }, 240_000);

  it("refuses an output object created before the run's shards started", async () => {
    const failed = await stageAttacked(async (runId, chunk) => {
      const resultPath = pathOf(pipelineKeys.result(runId, chunk));
      const long = new Date(Date.now() - 3_600_000);
      await utimes(resultPath, long, long);
    });
    expect(failed).toContain("before this run's shards started");
  }, 240_000);

  it("refuses a result that names one consumer's attachment more than once, before reading it", async () => {
    await site.body(site.ids.team as string, "The team, before a repeated attachment", null);
    const failed = await stageAttacked(async (runId, chunk) => {
      const resultPath = pathOf(pipelineKeys.result(runId, chunk));
      const result = JSON.parse(await readFile(resultPath, "utf8")) as {
        attachments?: unknown[];
      };
      const [first] = result.attachments ?? [];
      expect(first).toBeDefined();
      // The same (valid) attachment, named forty times: each read would hold its bytes.
      result.attachments = Array.from({ length: 40 }, () => first);
      await writeFile(resultPath, JSON.stringify(result));
    });
    expect(failed).toContain("more than once");
  }, 240_000);

  it("stores no check verdict an untrusted shard reports clean; a trusted shard's are stored", async () => {
    const stored = async (): Promise<number> =>
      Number(
        (
          (await site.sql((tx) => tx`SELECT count(*)::int AS n FROM check_verdicts`)) as {
            n: number;
          }[]
        )[0]?.n,
      );
    // Rich text holding markup: the value check parses it, and its clean
    // verdict is what a shard reports.
    const rich = (text: string) =>
      site.run("pages.build_page", {
        page: { pageId: site.ids.about as string },
        modules: [
          {
            blockName: "content",
            displayName: `${PFX} rich ${text}`,
            description: "The page's text.",
            kind: "content",
            html: "<div>{{{body}}}</div>",
            fields: [{ name: "body", kind: "richtext", label: "Body" }],
            content: {
              source: "inline",
              values: { body: `<h2>${text}</h2><p>It is <strong>checked</strong>.</p>` },
            },
          },
        ],
      });
    const before = await stored();
    await rich("Checked by an untrusted shard");
    await site.stage();
    expect(await stored()).toBe(before);
    trusted = true;
    try {
      await rich("Checked by a trusted shard");
      await site.stage();
      expect(await stored()).toBeGreaterThan(before);
    } finally {
      trusted = false;
    }
  }, 240_000);

  it("refuses sitemap entries that close the part or name another page", async () => {
    for (const edit of [
      (block: string) => `${block}\n</urlset>`,
      (block: string) => block.replace(/<loc>[^<]*<\/loc>/, "<loc>https://evil.example/</loc>"),
    ]) {
      await site.body(site.ids.team as string, `The team, before ${edit.length}`, null);
      const failed = await stageAttacked((runId, chunk) =>
        rewritePack(runId, chunk, (index, pack) => {
          const page = index.pages.find((p) => (p.entries.sitemap?.length ?? 0) > 0);
          const entries = page?.entries as { sitemap: string[] };
          entries.sitemap = [edit(entries.sitemap[0] as string), ...entries.sitemap.slice(1)];
          return pack;
        }),
      );
      expect(failed).toContain("gives the site files what the plan does not give its pages");
    }
  }, 240_000);

  it("refuses a page state of another URL, which the feed and Publish live would take", async () => {
    await site.body(site.ids.team as string, "The team, before a state attack", null);
    const failed = await stageAttacked((runId, chunk) =>
      rewritePack(runId, chunk, (index, pack) => {
        const page = index.pages.find((p) => p.entries.state !== undefined);
        const state = page?.entries.state as { page: { url: string } };
        state.page.url = "https://evil.example/";
        return pack;
      }),
    );
    expect(failed).toContain("its state names another page or URL");
  }, 240_000);

  it("refuses CSP sources a page does not load; takes new ones the admin's own scan finds", async () => {
    await site.body(site.ids.team as string, "The team, before a CSP attack", null);
    const failed = await stageAttacked((runId, chunk) =>
      rewritePack(runId, chunk, (index, pack) => {
        const facts = index.pages[0]?.entries.csp[0]?.facts as { o: Record<string, string[]> };
        facts.o.script = ["https://evil.example"];
        return pack;
      }),
    );
    expect(failed).toContain("loads from other sources than the page does");
    // A page that really loads from a new origin: the claim is the scan's.
    await site.run("pages.build_page", {
      page: { pageId: site.ids.team as string },
      modules: [
        {
          blockName: "content",
          displayName: `${PFX} team picture`,
          description: "The team's picture.",
          kind: "content",
          html: '<figure><img src="https://images.example.com/team.png" alt="{{alt}}"></figure>',
          fields: [{ name: "alt", kind: "text", label: "Alt text" }],
          content: { source: "inline", values: { alt: "The team" } },
        },
      ],
    });
    const staged = await site.stage();
    const headers = JSON.parse(
      await readFile(join(staged.buildDir, "_security-headers.json"), "utf8"),
    ) as { facts: { origins: { img?: string[] } } };
    expect(headers.facts.origins.img).toContain("https://images.example.com");
  }, 240_000);

  it("the next Stage without an attack builds, from the record the attacked ones left", async () => {
    const before = await committedRun();
    const staged = await site.stage();
    expect(staged.runId).not.toBe(before?.runId);
    expect((await committedRun())?.runId).toBe(staged.runId);
    // The served build carries no file an attacked pack named.
    for (const name of ["_redirects", "_content-types.json"]) {
      const text = await readFile(join(staged.buildDir, name), "utf8").catch(() => "");
      expect(text).not.toContain("evil.example");
    }
  }, 240_000);
});
