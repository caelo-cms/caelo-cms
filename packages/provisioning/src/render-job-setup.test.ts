// SPDX-License-Identifier: MPL-2.0

/**
 * The render job's setup (render-job-setup.ts) against a fake gcloud. The
 * load-bearing assertions are the trust boundary (epic #1872): the job's
 * service account may read the pipeline bucket, create objects under a
 * run's `out/` prefix there and write logs — no other bucket, no secret,
 * database, IAM, IAP or run rights, no VPC — and the admin may only run the
 * job with overrides, read its executions and use the pipeline bucket.
 */

import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { GcloudResult } from "./gcloud.js";
import {
  ensureRenderJob,
  PIPELINE_BUCKET_LIFECYCLE,
  RENDER_FORBIDDEN_ROLES,
  RENDER_TASK_SCRIPT,
  type RenderJobTarget,
  renderOutputsCondition,
  renderOutputsExpression,
} from "./render-job-setup.js";

const ok = (stdout = ""): GcloudResult => ({ ok: true, stdout, stderr: "", exitCode: 0 });
const fail = (stderr: string): GcloudResult => ({ ok: false, stdout: "", stderr, exitCode: 1 });

const RENDER_EMAIL = "caelo-production-render@acme.iam.gserviceaccount.com";
const RENDER = `serviceAccount:${RENDER_EMAIL}`;
const ADMIN_SA = "serviceAccount:caelo-production-run-sa@acme.iam.gserviceaccount.com";
const ADMIN_IMAGE = `europe-west1-docker.pkg.dev/caelo-website/caelo-cms-images/admin@sha256:${"a".repeat(64)}`;
const BUCKET = "acme-caelo-production-pipeline";

const TARGET: RenderJobTarget = {
  provider: "gcp",
  projectId: "acme",
  region: "europe-west1",
  env: "production",
  adminImageRef: ADMIN_IMAGE,
};

/**
 * A fake gcloud. It reads the files a call names (`--lifecycle-file`,
 * `--condition-from-file`) while they exist: the setup deletes them when it
 * returns.
 */
function fakeGcloud(overrides: [RegExp, GcloudResult][] = []) {
  const calls: string[][] = [];
  const files = new Map<string, unknown>();
  const rules: [RegExp, GcloudResult][] = [
    ...overrides,
    [/^iam service-accounts describe/, fail("NOT_FOUND")],
    [/^storage buckets list/, ok("gs://acme-caelo-production-static/\n")],
  ];
  const run = async (args: string[]) => {
    calls.push(args);
    for (const name of ["lifecycle-file", "condition-from-file"]) {
      const path = flag(args, name);
      if (path) files.set(`${name}:${calls.length - 1}`, JSON.parse(readFileSync(path, "utf8")));
    }
    const line = args.join(" ");
    return rules.find(([re]) => re.test(line))?.[1] ?? ok("");
  };
  return { run, calls, files };
}

function flag(args: string[], name: string): string | undefined {
  return args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}

/** Every IAM grant the setup made, as {where, member, role, condition}. */
function grants(calls: string[][]) {
  return calls
    .filter((c) => c.includes("add-iam-policy-binding"))
    .map((c) => ({
      where: c.slice(0, c.indexOf("add-iam-policy-binding") + 2).join(" "),
      member: flag(c, "member"),
      role: flag(c, "role") as string,
      condition: flag(c, "condition"),
      conditionFromFile: flag(c, "condition-from-file") !== undefined,
    }));
}

const deployOf = (calls: string[][]) =>
  calls.find((c) => c[0] === "run" && c[1] === "jobs" && c[2] === "deploy") as string[];

/**
 * IAM's `extract()` as Google documents it (IAM Conditions attribute
 * reference): the text between the first occurrence of the prefix and the
 * next occurrence of the suffix, and empty when either is missing.
 */
function iamExtract(value: string, template: string): string {
  const m = /^(.*)\{[A-Za-z0-9_]+\}(.*)$/s.exec(template);
  if (!m) throw new Error(`not an extract template: ${template}`);
  const [prefix, suffix] = [m[1] as string, m[2] as string];
  const from = prefix === "" ? 0 : value.indexOf(prefix);
  if (from === -1) return "";
  const start = from + prefix.length;
  if (suffix === "") return value.slice(start);
  const end = value.indexOf(suffix, start);
  return end === -1 ? "" : value.slice(start, end);
}

/**
 * Evaluate {@link renderOutputsExpression} for an object name, with the two
 * functions it uses. It fails on any other shape, so a changed expression
 * cannot pass by not being understood.
 */
function mayCreate(bucket: string, objectName: string): boolean {
  const expression = renderOutputsExpression(bucket);
  const m =
    /^resource\.name\.startsWith\("([^"]+)"\) && resource\.name\.extract\("([^"]+)"\) != ""$/.exec(
      expression,
    );
  if (!m) throw new Error(`the test does not know this expression: ${expression}`);
  const resourceName = `projects/_/buckets/${bucket}/objects/${objectName}`;
  return resourceName.startsWith(m[1] as string) && iamExtract(resourceName, m[2] as string) !== "";
}

describe("ensureRenderJob", () => {
  it("grants the job read on the pipeline bucket, create under a run's out/ and logs — nothing else", async () => {
    const { run, calls, files } = fakeGcloud();
    const r = await ensureRenderJob(TARGET, { run, sleep: async () => {} });
    expect(r.ok).toBe(true);
    const job = grants(calls).filter((g) => g.member === RENDER);
    expect(job.map((g) => [g.where, g.role])).toEqual([
      [`storage buckets add-iam-policy-binding gs://${BUCKET}`, "roles/storage.objectViewer"],
      [`storage buckets add-iam-policy-binding gs://${BUCKET}`, "roles/storage.objectCreator"],
      ["projects add-iam-policy-binding acme", "roles/logging.logWriter"],
    ]);
    for (const g of job) {
      for (const forbidden of RENDER_FORBIDDEN_ROLES) {
        expect(g.role.startsWith(forbidden)).toBe(false);
      }
    }
    // Reading is unconditional (a missing input must answer 404, and a
    // conditional read cannot list); creating is conditional.
    expect(job[0]?.condition).toBe("None");
    expect(job[1]?.conditionFromFile).toBe(true);
    expect([...files.entries()].filter(([k]) => k.startsWith("condition-from-file"))).toEqual([
      [expect.any(String), renderOutputsCondition(BUCKET)],
    ]);
    // No grant on any other bucket, and nothing on IAP.
    expect(
      calls
        .filter((c) => c.includes(`--member=${RENDER}`) && c[0] === "storage")
        .every((c) => c.includes(`gs://${BUCKET}`)),
    ).toBe(true);
    expect(calls.some((c) => c.join(" ").includes("iap") && c.includes(`--member=${RENDER}`))).toBe(
      false,
    );
  });

  it("confines creating to runs/<run>/out/: no input, no kept object, no other prefix", () => {
    const run = "0b8f6c1e-6c55-4c6e-9d0a-0d6a3a0f7a11";
    for (const allowed of [
      `runs/${run}/out/chunks/0.pack`,
      `runs/${run}/out/chunks/12.index.json`,
      `runs/${run}/out/chunks/12.result.json`,
      `runs/${run}/out/shards/4.json`,
    ]) {
      expect([allowed, mayCreate(BUCKET, allowed)]).toEqual([allowed, true]);
    }
    for (const refused of [
      `runs/${run}/in/manifest.json`,
      `runs/${run}/in/bundle/site.0123456789abcdef`,
      `runs/${run}/in/chunks/12.json`,
      `packs/${run}/12.core.references`,
      `entries/${run}.jsonl`,
      `faces/${run}.json`,
      `content/${run}/12.json`,
      `out/chunks/0.pack`,
      `runs/out/`,
      // A name outside runs/ that only contains the pattern further in.
      `packs/objects/runs/${run}/out/0.pack`,
      // Another bucket's object named like this one.
      `../../../buckets/other/objects/runs/${run}/out/0.pack`,
    ]) {
      expect([refused, mayCreate(BUCKET, refused)]).toEqual([refused, false]);
    }
    // The run segment is not held to one path segment: a name under a
    // run's in/ that itself has an /out/ segment passes. Nothing reads such
    // a name (no input's key holds /out/, which the parity test checks
    // against every key builder), and it goes with its run.
    expect(mayCreate(BUCKET, `runs/${run}/in/chunks/x/out/y`)).toBe(true);
    // The expression names this install's bucket and no other.
    expect(renderOutputsExpression(BUCKET)).toContain(
      `"projects/_/buckets/${BUCKET}/objects/runs/"`,
    );
  });

  it("gives the admin run-with-overrides + view on the job and the bucket, nothing on the job's account", async () => {
    const { run, calls } = fakeGcloud();
    await ensureRenderJob(TARGET, { run, sleep: async () => {} });
    expect(
      grants(calls)
        .filter((g) => g.member === ADMIN_SA)
        .map((g) => [g.where, g.role, g.condition]),
    ).toEqual([
      [`storage buckets add-iam-policy-binding gs://${BUCKET}`, "roles/storage.objectUser", "None"],
      [
        "run jobs add-iam-policy-binding caelo-production-render",
        "roles/run.jobsExecutorWithOverrides",
        undefined,
      ],
      ["run jobs add-iam-policy-binding caelo-production-render", "roles/run.viewer", undefined],
    ]);
    // No signing: the admin gets no token-creator grant from this setup.
    expect(calls.some((c) => c.join(" ").includes("serviceAccountTokenCreator"))).toBe(false);
  });

  it("no principal but the job and the admin gets a grant", async () => {
    const { run, calls } = fakeGcloud();
    await ensureRenderJob(TARGET, { run, sleep: async () => {} });
    for (const g of grants(calls)) expect([RENDER, ADMIN_SA]).toContain(g.member as string);
  });

  it("points the job at a task script the admin image ships", () => {
    const repoRoot = join(import.meta.dir, "..", "..", "..");
    expect(RENDER_TASK_SCRIPT.startsWith("/app/packages/admin-core/")).toBe(true);
    expect(existsSync(join(repoRoot, RENDER_TASK_SCRIPT.slice("/app/".length)))).toBe(true);
  });

  it("deploys the admin image as its own SA: 1 vCPU / 2 GiB, no fixed width, no secrets, no VPC, no database", async () => {
    const { run, calls } = fakeGcloud();
    await ensureRenderJob(TARGET, { run, sleep: async () => {} });
    const deploy = deployOf(calls);
    expect(flag(deploy, "image")).toBe(ADMIN_IMAGE);
    expect(flag(deploy, "service-account")).toBe(RENDER_EMAIL);
    expect(flag(deploy, "args")).toBe(`--bun,${RENDER_TASK_SCRIPT}`);
    expect(flag(deploy, "cpu")).toBe("1");
    expect(flag(deploy, "memory")).toBe("2Gi");
    // Cloud Run refuses a job whose fixed width exceeds the CPU quota
    // (#1764): each execution names its own number of tasks.
    expect(flag(deploy, "parallelism")).toBe("0");
    expect(deploy.some((a) => a.startsWith("--tasks"))).toBe(false);
    // A task that dies is not started again: a second start would wait for
    // chunk inputs the coordinator already took in and deleted, and fail the
    // Stage ten minutes later instead of at once.
    expect(flag(deploy, "max-retries")).toBe("0");
    expect(flag(deploy, "set-env-vars")).toBe(`CAELO_PROVIDER=gcp,CAELO_PIPELINE_BUCKET=${BUCKET}`);
    const line = deploy.join(" ");
    for (const banned of [
      "--network",
      "--subnet",
      "--vpc",
      "--set-secrets",
      "--update-secrets",
      "--set-cloudsql-instances",
      "DATABASE_URL",
    ]) {
      expect(line).not.toContain(banned);
    }
  });

  it("creates the bucket private, in the install's region, and deletes by age only under runs/", async () => {
    const fresh = fakeGcloud();
    await ensureRenderJob(TARGET, { run: fresh.run, sleep: async () => {} });
    const create = fresh.calls.find(
      (c) => c.slice(0, 3).join(" ") === "storage buckets create",
    ) as string[];
    expect(create).toContain(`gs://${BUCKET}`);
    expect(create).toContain("--public-access-prevention");
    expect(create).toContain("--uniform-bucket-level-access");
    expect(create).toContain("--location=europe-west1");
    const lifecycle = [...fresh.files.entries()].find(([k]) => k.startsWith("lifecycle-file"));
    expect(lifecycle?.[1]).toEqual(PIPELINE_BUCKET_LIFECYCLE);
    // Every rule is confined to runs/: the admin's kept objects (the pack
    // indexes page rows name) are never deleted by age.
    for (const rule of PIPELINE_BUCKET_LIFECYCLE.rule) {
      expect(rule.condition.matchesPrefix).toEqual(["runs/"]);
    }

    const existing = fakeGcloud([[/^storage buckets list/, ok(`gs://${BUCKET}/\n`)]]);
    expect((await ensureRenderJob(TARGET, { run: existing.run, sleep: async () => {} })).ok).toBe(
      true,
    );
    expect(existing.calls.some((c) => c.slice(0, 3).join(" ") === "storage buckets create")).toBe(
      false,
    );
    // An existing bucket still gets the lifecycle (a converge repairs it).
    expect(existing.calls.some((c) => flag(c, "lifecycle-file") !== undefined)).toBe(true);
  });

  it("deploys the same shape on gcp-firebase", async () => {
    const { run, calls } = fakeGcloud();
    await ensureRenderJob({ ...TARGET, provider: "gcp-firebase" }, { run, sleep: async () => {} });
    expect(flag(deployOf(calls), "set-env-vars")).toBe(
      `CAELO_PROVIDER=gcp-firebase,CAELO_PIPELINE_BUCKET=${BUCKET}`,
    );
  });

  it("refuses an image that is not pinned by digest", async () => {
    const { run, calls } = fakeGcloud();
    const r = await ensureRenderJob({ ...TARGET, adminImageRef: "x/admin:latest" }, { run });
    expect(r.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("stops at the first failed grant and names it, before deploying", async () => {
    const { run, calls } = fakeGcloud([
      [
        /^storage buckets add-iam-policy-binding gs:\/\/acme-caelo-production-pipeline --member=serviceAccount:caelo-production-render\S* --role=roles\/storage\.objectCreator/,
        fail("PERMISSION_DENIED"),
      ],
    ]);
    const r = await ensureRenderJob(TARGET, { run, sleep: async () => {} });
    expect(r).toMatchObject({
      ok: false,
      error: expect.stringContaining("roles/storage.objectCreator"),
    });
    expect(calls.some((c) => c[2] === "deploy")).toBe(false);
  });

  it("says when the bucket name is taken by another project", async () => {
    const { run } = fakeGcloud([
      [/^storage buckets create/, fail("HTTPError 409: already exists")],
    ]);
    const r = await ensureRenderJob(TARGET, { run, sleep: async () => {} });
    expect(r).toMatchObject({
      ok: false,
      error: expect.stringContaining("does not belong to project acme"),
    });
  });

  it("leaves no condition or lifecycle file behind", async () => {
    const { run, calls } = fakeGcloud();
    await ensureRenderJob(TARGET, { run, sleep: async () => {} });
    const paths = calls.flatMap((c) =>
      ["lifecycle-file", "condition-from-file"].flatMap((n) => flag(c, n) ?? []),
    );
    expect(paths.length).toBe(2);
    for (const p of paths) expect(existsSync(p)).toBe(false);
  });
});
