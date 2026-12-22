// SPDX-License-Identifier: MPL-2.0

/**
 * Review of #1883 — how `runGenerator` stops a build.
 *
 * The request limit and the operator's Stop let the generator end its chunk
 * (it says it is stopping, then gets a grace); a generator that does not
 * answer within a few seconds is killed. A lost lease, and a carrier that
 * went away, end it at once, also while it ends its chunk after a graceful
 * stop. A stub generator plays each part.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import type { DeployTarget } from "@caelo-cms/static-generator";
import { GracefulBuildStop } from "../build-stop.js";
import { runGenerator } from "../generator-subprocess.js";

/**
 * The stub: after its config line it reports progress and waits. Asked to
 * stop, it behaves as `CAELO_STUB_STOP` says: `ends` (says it is stopping
 * and ends its chunk), `hangs` (says it is stopping and never ends) or
 * `deaf` (never answers).
 */
const STUB = `
import { createInterface } from "node:readline";
const mode = process.env.CAELO_STUB_STOP;
const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
let configured = false;
setTimeout(() => process.exit(3), 120_000);
lines.on("line", (line) => {
  if (!configured) {
    configured = true;
    process.stdout.write(JSON.stringify({ kind: "progress", pagesDone: 0, pagesTotal: 8 }) + "\\n");
    return;
  }
  const msg = JSON.parse(line);
  if (msg.kind !== "stop" || mode === "deaf") return;
  process.stdout.write(JSON.stringify({ kind: "stopping" }) + "\\n");
  if (mode === "ends") {
    const stopped = { pagesDone: 4, pagesTotal: 8 };
    process.stdout.write(
      JSON.stringify({ kind: "error", message: "4 of the 8 pages it planned were built before the build stopped", stopped }) + "\\n",
      () => process.exit(1),
    );
  }
});
`;

const CTX: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "generator-stop",
};

const TARGET: DeployTarget = {
  id: "00000000-0000-0000-0000-000000000001",
  name: "staging",
  env: "staging",
  outDir: "output/staging",
  baseUrl: "https://example.com",
  robotsDefault: "noindex",
};

const ENV = {
  // runGenerator hands them to the generator, which this stub never opens.
  ADMIN_DATABASE_URL: "postgres://stub@127.0.0.1:1/cms_admin",
  PUBLIC_ADMIN_DATABASE_URL: "postgres://stub@127.0.0.1:1/cms_public",
};
const saved: Record<string, string | undefined> = {};
let dir = "";
let stub = "";

beforeAll(async () => {
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  dir = await mkdtemp(join(tmpdir(), "caelo-generator-stop-"));
  stub = join(dir, "stub-generator.ts");
  await writeFile(stub, STUB);
});

afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  delete process.env.CAELO_STUB_STOP;
  await rm(dir, { recursive: true, force: true });
});

/** Run the stub with `mode`; `act` gets the stop and kill controllers once it runs. */
async function stubRun(
  mode: "ends" | "hangs" | "deaf",
  act: (stop: AbortController, kill: AbortController) => void,
) {
  process.env.CAELO_STUB_STOP = mode;
  const stop = new AbortController();
  const kill = new AbortController();
  const started = Date.now();
  const outcome = runGenerator(new OperationRegistry(), {} as unknown as DatabaseAdapter, CTX, {
    runId: "00000000-0000-0000-0000-0000000000bb",
    target: TARGET,
    publishAt: new Date(0).toISOString(),
    mediaDelivery: "reference",
    cliPath: stub,
    repoRoot: dir,
    signal: stop.signal,
    killSignal: kill.signal,
  });
  // The stub is up once it read its config; a stop before that is a kill.
  await Bun.sleep(1000);
  act(stop, kill);
  const r = await outcome;
  return { r, ms: Date.now() - started - 1000 };
}

describe("runGenerator — how a build is stopped (review of #1883)", () => {
  it("lets the generator end its chunk on the request limit, and says how far it got", async () => {
    const { r } = await stubRun("ends", (stop) =>
      stop.abort(new GracefulBuildStop("request-limit", "it reached the request limit")),
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.stopped).toEqual({ pagesDone: 4, pagesTotal: 8, kind: "request-limit" });
    expect(r.message).toContain("4 of the 8 pages it planned were built");
  }, 30_000);

  it("names the operator's Stop as such", async () => {
    const { r } = await stubRun("ends", (stop) =>
      stop.abort(new GracefulBuildStop("operator", "the operator stopped it")),
    );
    expect(r.ok ? null : r.stopped?.kind).toBe("operator");
  }, 30_000);

  it("kills a generator that does not answer the stop within a few seconds", async () => {
    const { r, ms } = await stubRun("deaf", (stop) =>
      stop.abort(new GracefulBuildStop("request-limit", "it reached the request limit")),
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.stopped).toBeUndefined();
    expect(ms).toBeGreaterThanOrEqual(2_500);
    expect(ms).toBeLessThan(15_000);
  }, 30_000);

  it("kills at once on a lost lease, without a graceful stop", async () => {
    const { r, ms } = await stubRun("ends", (_stop, kill) =>
      kill.abort(new Error("its lease was lost")),
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.stopped).toBeUndefined();
    expect(r.message).toContain("its lease was lost");
    expect(ms).toBeLessThan(2_000);
  }, 30_000);

  it("kills at once when the lease is lost while the generator ends its chunk", async () => {
    const { r, ms } = await stubRun("hangs", (stop, kill) => {
      stop.abort(new GracefulBuildStop("request-limit", "it reached the request limit"));
      // Within the grace (60 s), after the stub said it is stopping.
      setTimeout(() => kill.abort(new Error("its lease was lost")), 500);
    });
    expect(r.ok).toBe(false);
    expect(ms).toBeLessThan(5_000);
  }, 30_000);

  it("kills at once when the carrier goes away while the generator ends its chunk", async () => {
    const { r, ms } = await stubRun("hangs", (stop) => {
      const reason = new GracefulBuildStop("request-limit", "it reached the request limit");
      stop.abort(reason);
      setTimeout(() => reason.kill(), 500);
    });
    expect(r.ok).toBe(false);
    expect(ms).toBeLessThan(5_000);
  }, 30_000);

  it("ends a build at once on any other abort (a carrier gone before a stop)", async () => {
    const { r, ms } = await stubRun("ends", (stop) =>
      stop.abort(new Error("its build carrier job stopped")),
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.stopped).toBeUndefined();
    expect(ms).toBeLessThan(2_000);
  }, 30_000);
});
