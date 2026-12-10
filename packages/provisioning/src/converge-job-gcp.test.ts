// SPDX-License-Identifier: MPL-2.0

/**
 * The parts of the converge job's Google Cloud wiring (#819) that parse
 * what gcloud says, and its checkpoint document in the ops bucket.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type ConvergeCheckpoint,
  convergeCheckpointUrl,
  readConvergeCheckpoint,
  writeConvergeCheckpoint,
} from "./converge-checkpoint.js";
import { convergeExecutionNameError, deployedSiteMismatch } from "./converge-job-gcp.js";
import type { GcloudResult } from "./gcloud.js";
import { deployedOwnerMismatch } from "./operator-access.js";
import type { SyncGcloud } from "./state-store.js";
import { installStateCondition } from "./upgrader-setup.js";

describe("the converge checkpoint", () => {
  const BUCKET = "acme-caelo-ops";
  const fakeBucket = () => {
    const objects = new Map<string, string>();
    const run: SyncGcloud = (args, input): GcloudResult => {
      if (args[1] === "cat") {
        const v = objects.get(args[2] as string);
        return v === undefined
          ? { ok: false, stdout: "", stderr: "One or more URLs matched no objects.", exitCode: 1 }
          : { ok: true, stdout: v, stderr: "", exitCode: 0 };
      }
      objects.set(args[3] as string, input ?? "");
      return { ok: true, stdout: "", stderr: "", exitCode: 0 };
    };
    return { run, objects };
  };
  const CHECKPOINT: ConvergeCheckpoint = {
    statusVersion: 1,
    installId: "gcp-acme",
    execution: "caelo-production-converge-x7k2p",
    state: "running",
    phase: "converge",
    caeloVersion: "0.11.0",
    startedAt: "2026-10-19T12:00:00Z",
    updatedAt: "2026-10-19T12:05:00Z",
    targetVersion: "0.11.0",
    fromVersion: "0.10.53",
    requestId: "11111111-2222-4333-8444-555555555555",
    backup: { projectId: "acme", instance: "caelo-production-pg-x", backupId: "1760000000" },
    priorRevisions: { admin: "a-00001", gateway: "g-00001" },
  };

  it("lives outside install/, where the upgrader may write, and round-trips (#883 review)", () => {
    const { run, objects } = fakeBucket();
    expect(readConvergeCheckpoint(BUCKET, run)).toBeNull();
    writeConvergeCheckpoint(BUCKET, CHECKPOINT, run);
    expect([...objects.keys()]).toEqual(["gs://acme-caelo-ops/converge/converge-job.json"]);
    expect(convergeCheckpointUrl(BUCKET)).toBe("gs://acme-caelo-ops/converge/converge-job.json");
    expect(readConvergeCheckpoint(BUCKET, run)).toEqual(CHECKPOINT);
    // The upgrader's only object grant on the bucket is conditioned on
    // install/ — the checkpoint is not under it.
    const condition = installStateCondition(BUCKET);
    const prefix = /objects\/([^"]+)"/.exec(condition)?.[1] ?? "";
    expect(prefix).toBe("install/");
    expect(convergeCheckpointUrl(BUCKET).startsWith(`gs://${BUCKET}/${prefix}`)).toBe(false);
  });

  it("refuses a document it does not understand", () => {
    const { run, objects } = fakeBucket();
    objects.set(convergeCheckpointUrl(BUCKET), JSON.stringify({ ...CHECKPOINT, fromVersion: "x" }));
    expect(() => readConvergeCheckpoint(BUCKET, run)).toThrow(/not a job status/);
  });
});

describe("deployedOwnerMismatch (#883 review)", () => {
  const job = (members: string | null) =>
    JSON.stringify({
      spec: {
        template: {
          spec: {
            template: {
              spec: {
                containers: [
                  {
                    env: [
                      { name: "CAELO_OPERATOR_ACCESS_IAP_WEB", value: "x" },
                      ...(members === null
                        ? []
                        : [{ name: "CAELO_OPERATOR_ACCESS_STATIC_MEMBERS", value: members }]),
                    ],
                  },
                ],
              },
            },
          },
        },
      },
    });

  it("accepts install.json's Owner when the deployed IAP members are exactly it", () => {
    expect(deployedOwnerMismatch(job("user:owner@acme.com"), "Owner@Acme.com")).toBeNull();
  });

  it("refuses an Owner email the deployed access settings do not admit (a tampered install.json)", () => {
    const why = deployedOwnerMismatch(job("user:owner@acme.com"), "attacker@evil.example");
    expect(why).toContain("user:owner@acme.com");
    expect(why).toContain("user:attacker@evil.example");
  });

  it("refuses when the deployed members cannot be read — never assumes they match", () => {
    expect(deployedOwnerMismatch(job(null), "owner@acme.com")).toContain("sets no");
    expect(deployedOwnerMismatch("not json", "owner@acme.com")).toContain("not JSON");
    expect(
      deployedOwnerMismatch(job("user:owner@acme.com,user:x@y.z"), "owner@acme.com"),
    ).not.toBeNull();
  });
});

describe("deployedSiteMismatch (#883 review, round 2)", () => {
  const admin = (env: Record<string, string>) =>
    JSON.stringify({
      spec: {
        template: {
          spec: {
            containers: [{ env: Object.entries(env).map(([name, value]) => ({ name, value })) }],
          },
        },
      },
    });
  const META = { domain: "acme.com", region: "europe-west1" } as const;
  const SERVED = { CAELO_SITE_URL: "https://acme.com", CAELO_STAGING_HOST: "staging.acme.com" };

  it("accepts the records of the site the admin serves, in the job's own region", () => {
    expect(deployedSiteMismatch(admin(SERVED), META, "europe-west1")).toBeNull();
    // An admin from before #650 has no staging host yet: the default is fine.
    expect(
      deployedSiteMismatch(admin({ CAELO_SITE_URL: "https://acme.com" }), META, "europe-west1"),
    ).toBeNull();
  });

  it("refuses a tampered domain, staging host or region: the provisioner would act on it", () => {
    expect(
      deployedSiteMismatch(admin(SERVED), { ...META, domain: "evil.example" }, "europe-west1"),
    ).toContain("https://evil.example");
    expect(
      deployedSiteMismatch(
        admin(SERVED),
        { ...META, stagingDomain: "staging.evil.example" },
        "europe-west1",
      ),
    ).toContain("staging.evil.example");
    expect(
      deployedSiteMismatch(
        admin({ CAELO_SITE_URL: "https://acme.com" }),
        { ...META, stagingDomain: "staging.evil.example" },
        "europe-west1",
      ),
    ).not.toBeNull();
    expect(
      deployedSiteMismatch(admin(SERVED), { ...META, region: "us-central1" }, "europe-west1"),
    ).toContain("us-central1");
  });

  it("refuses when the admin's site cannot be read — never assumes it matches", () => {
    expect(deployedSiteMismatch("not json", META, "europe-west1")).not.toBeNull();
    expect(deployedSiteMismatch(admin({}), META, "europe-west1")).toContain("CAELO_SITE_URL");
  });
});

describe("convergeExecutionNameError (#883 review)", () => {
  it("accepts a run of the converge job and no name at all (outside Cloud Run)", () => {
    expect(convergeExecutionNameError("caelo-production-converge-x7k2p")).toBeNull();
    expect(convergeExecutionNameError(null)).toBeNull();
  });

  it("refuses a run of another job or a value that is no Cloud Run name", () => {
    expect(convergeExecutionNameError("caelo-production-upgrader-x1")).not.toBeNull();
    expect(convergeExecutionNameError("caelo-production-converge-X;rm")).not.toBeNull();
  });
});

describe("the converge job's records (v0.12.29)", () => {
  // The job's Pulumi stack work dir is in its container, and the ops bucket
  // keeps no stack settings: a pin there would vanish with the container.
  // v0.12.29 failed a finished update over such a pin and printed a
  // recovery command naming the container's path. The job records
  // install.json only, like the upgrader job.
  const source = readFileSync(resolve(import.meta.dir, "converge-job-gcp.ts"), "utf8");

  it("records the rolled release without a stack config", () => {
    expect(source).toContain('{ runsIn: "job-container", manifest: m }');
    expect(source).not.toContain('runsIn: "operator-machine"');
    expect(source).not.toContain("writeImageDigestsToStack");
  });

  it("fails the request only on install.json, with its reason", () => {
    expect(source).toContain(
      "unrecorded = records.installJson.ok ? null : records.installJson.reason;",
    );
  });
});
