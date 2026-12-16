// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1772 — the connection budget's memory constants are measured, and
 * a measurement belongs to the PostgreSQL major it was taken on
 * (`MEASURED_POSTGRES_MAJORS` in `@caelo-cms/shared` pool-budget-memory.ts).
 *
 * The test that measures them (admin-core
 * backend-memory.integration.test.ts) refuses to pass on any other major.
 * PR CI runs it on one major and the release gate on another, so a gate
 * moved to an unmeasured major would first fail at a release cut, after
 * the release PR merged. This scan fails earlier, in the pull request that
 * moves anything: every Postgres a workflow starts, and every Postgres an
 * adapter deploys, is a measured major.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MEASURED_POSTGRES_MAJORS } from "../packages/shared/src/pool-budget-memory.js";

const REPO_ROOT = resolve(import.meta.dir, "..");
const read = (path: string): string => readFileSync(resolve(REPO_ROOT, path), "utf8");

/**
 * Every `postgres:<major>…` image a text names, as [image, major], with the
 * registry path it is pulled through (`mirror.gcr.io/library/postgres:17`).
 * Not a host of that name in a database URL (`…@postgres:5432/cms_public`).
 */
function postgresImages(text: string): [string, number][] {
  return [...text.matchAll(/(?<![@/\w.-])(?:[\w.-]+\/)*postgres:(\d{1,2})(?!\d)[\w.-]*/g)].map(
    (m) => [m[0], Number(m[1])],
  );
}

/** The Postgres major each adapter deploys, read from where it sets it. */
const ADAPTER_MAJORS: readonly { readonly file: string; readonly major: RegExp }[] = [
  { file: "packages/provisioning/stacks/gcp/index.ts", major: /databaseVersion: "POSTGRES_(\d+)"/ },
  {
    file: "packages/provisioning/stacks/gcp-firebase/index.ts",
    major: /databaseVersion: "POSTGRES_(\d+)"/,
  },
  { file: "packages/provisioning/stacks/aws/index.ts", major: /engineVersion: "(\d+)\.\d+"/ },
  { file: "packages/provisioning/stacks/azure/index.ts", major: /^\s*version: "(\d+)",$/m },
  { file: "packages/provisioning/src/compose.ts", major: /image: postgres:(\d+)/ },
];

describe("#1772 — every Postgres the budget's constants meet is one they were measured on", () => {
  it("the majors measured are the ones production and CI run", () => {
    expect([...MEASURED_POSTGRES_MAJORS]).toEqual([16, 17]);
  });

  it("every workflow and the dev stack start a measured major", () => {
    const workflows = readdirSync(resolve(REPO_ROOT, ".github/workflows"))
      .filter((name) => name.endsWith(".yml"))
      .map((name) => `.github/workflows/${name}`);
    const found = [...workflows, "docker-compose.yml"].flatMap((file) =>
      postgresImages(read(file)).map(([image, major]) => ({ file, image, major })),
    );
    // PR CI, the release gate, the image smoke test, the scale gate and the dev stack.
    expect(found.length).toBeGreaterThanOrEqual(5);
    expect(found.map((f) => f.file)).toContain(".github/workflows/release.yml");
    expect(found.filter((f) => !MEASURED_POSTGRES_MAJORS.includes(f.major))).toEqual([]);
  });

  it("every adapter deploys a measured major", () => {
    for (const { file, major } of ADAPTER_MAJORS) {
      const match = major.exec(read(file));
      expect({ file, found: match !== null }).toEqual({ file, found: true });
      expect({ file, measured: MEASURED_POSTGRES_MAJORS.includes(Number(match?.[1])) }).toEqual({
        file,
        measured: true,
      });
    }
  });

  it("reads an image's major, whatever its tag", () => {
    expect(postgresImages("image: postgres:16\n  postgres:17-alpine \\\n")).toEqual([
      ["postgres:16", 16],
      ["postgres:17-alpine", 17],
    ]);
    expect(postgresImages("image: mirror.gcr.io/library/postgres:16\n")).toEqual([
      ["mirror.gcr.io/library/postgres:16", 16],
    ]);
    expect(postgresImages("postgres://user@host:5432/db")).toEqual([]);
    // The service container's host name in a URL is no image.
    expect(postgresImages("postgres://role:pw@postgres:5432/cms_public")).toEqual([]);
  });
});
