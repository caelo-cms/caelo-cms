// SPDX-License-Identifier: MPL-2.0

/**
 * recordRolledDigests (#860): a CLI upgrade whose records could not be
 * written used to exit 0 with a warning, leaving install.json naming the
 * previous release. It now reports failure (the command exits non-zero)
 * with the exact fix, and never skips one record because another failed.
 */

import { describe, expect, it } from "bun:test";
import type { ImageDigests } from "../install-state.js";
import {
  type RecordRolledDeps,
  recordRolledDigests,
  rolledRecordsOk,
  unrecordedRecords,
} from "./record-rolled.js";

const DIGESTS: ImageDigests = {
  admin: `sha256:${"a".repeat(64)}`,
  gateway: `sha256:${"b".repeat(64)}`,
};

function deps(overrides: Partial<RecordRolledDeps> = {}) {
  const lines: { level: string; message: string }[] = [];
  const calls: string[] = [];
  const d: RecordRolledDeps = {
    recordInstall: (_digests, version) => {
      calls.push(`install ${version}`);
    },
    stack: {
      pin: async () => {
        calls.push("stack");
        return { removedOverrides: [] };
      },
      recovery: () => "  pulumi config set …",
    },
    installJsonLocation: "gs://acme-caelo-ops/install/install.json",
    log: {
      info: (message) => lines.push({ level: "info", message }),
      warn: (message) => lines.push({ level: "warn", message }),
      error: (message) => lines.push({ level: "error", message }),
    },
    ...overrides,
  };
  return { d, lines, calls };
}

describe("recordRolledDigests", () => {
  it("records install.json and the stack config", async () => {
    const { d, calls, lines } = deps();
    const outcome = await recordRolledDigests(DIGESTS, "0.10.53", d);
    expect(outcome).toEqual({ installJson: { ok: true }, stackConfig: { ok: true } });
    expect(rolledRecordsOk(outcome)).toBe(true);
    expect(unrecordedRecords(outcome)).toEqual([]);
    expect(calls).toEqual(["install 0.10.53", "stack"]);
    expect(lines.filter((l) => l.level === "error")).toEqual([]);
  });

  it("regression #860: a failed install.json write fails the upgrade, with the exact fix", async () => {
    const { d, calls, lines } = deps({
      recordInstall: () => {
        throw new Error("Could not write gs://acme-caelo-ops/install/install.json: 403");
      },
    });
    const outcome = await recordRolledDigests(DIGESTS, "0.10.53", d);
    expect(rolledRecordsOk(outcome)).toBe(false);
    // The outcome names the record that failed, and only that one.
    expect(outcome.installJson).toEqual({
      ok: false,
      reason: "Could not write gs://acme-caelo-ops/install/install.json: 403",
    });
    expect(outcome.stackConfig).toEqual({ ok: true });
    expect(unrecordedRecords(outcome)).toEqual([
      "install.json (Could not write gs://acme-caelo-ops/install/install.json: 403)",
    ]);
    const error = lines.find((l) => l.level === "error")?.message ?? "";
    expect(error).toContain("gs://acme-caelo-ops/install/install.json");
    expect(error).toContain(DIGESTS.admin);
    expect(error).toContain('"releaseVersion": "0.10.53"');
    // The stack config is still pinned.
    expect(calls).toEqual(["stack"]);
  });

  it("regression #865: with no known version, the manual fix removes the stale releaseVersion", async () => {
    const { d, lines } = deps({
      recordInstall: () => {
        throw new Error("403");
      },
    });
    expect(rolledRecordsOk(await recordRolledDigests(DIGESTS, null, d))).toBe(false);
    const error = lines.find((l) => l.level === "error")?.message ?? "";
    expect(error).toContain(DIGESTS.admin);
    expect(error).not.toContain('"releaseVersion":');
    expect(error).toContain('delete the "releaseVersion" field');
  });

  it("with a known version, the manual fix sets it and says nothing about deleting it", async () => {
    const { d, lines } = deps({
      recordInstall: () => {
        throw new Error("403");
      },
    });
    await recordRolledDigests(DIGESTS, "0.10.53", d);
    const error = lines.find((l) => l.level === "error")?.message ?? "";
    expect(error).not.toContain("delete the");
  });

  it("a failed stack-config pin fails the upgrade too, with the commands to run", async () => {
    const { d, lines } = deps({
      stack: {
        pin: async () => {
          throw new Error("passphrase missing");
        },
        recovery: () => "  pulumi config set …",
      },
    });
    const outcome = await recordRolledDigests(DIGESTS, "0.10.53", d);
    expect(rolledRecordsOk(outcome)).toBe(false);
    expect(outcome.installJson).toEqual({ ok: true });
    expect(unrecordedRecords(outcome)).toEqual([
      "the Pulumi stack config on this machine (passphrase missing)",
    ]);
    expect(lines.find((l) => l.level === "error")?.message).toContain("pulumi config set");
  });

  it("regression v0.12.29: a Pulumi failure names Pulumi's own error, not the SDK's code: -2", async () => {
    // The Automation API's CommandError, as the converge job got it from an
    // unparsable Pulumi.yaml: the first line is the SDK's catch-all code.
    const sdkError = new Error(
      [
        "code: -2",
        " stdout: ",
        " stderr: Command failed with exit code 255: pulumi stack select --stack production --non-interactive",
        "error: could not unmarshal '/w/Pulumi.yaml': invalid YAML file: yaml: line 74: mapping values are not allowed in this context",
        " err?: Error: Command failed with exit code 255",
      ].join("\n"),
    );
    const { d, lines } = deps({
      stack: {
        pin: async () => {
          throw sdkError;
        },
        recovery: () => "  pulumi config set …",
      },
    });
    const outcome = await recordRolledDigests(DIGESTS, "0.12.29", d);
    expect(outcome.stackConfig).toEqual({
      ok: false,
      reason:
        "error: could not unmarshal '/w/Pulumi.yaml': invalid YAML file: yaml: line 74: mapping values are not allowed in this context",
    });
    const error = lines.find((l) => l.level === "error")?.message ?? "";
    expect(error).toContain("invalid YAML file");
    expect(error).not.toContain("code: -2");
  });

  it("a run that keeps no stack config (the converge job) records install.json and never pins", async () => {
    const { d, calls, lines } = deps({ stack: null });
    const outcome = await recordRolledDigests(DIGESTS, "0.12.29", d);
    expect(outcome).toEqual({ installJson: { ok: true }, stackConfig: null });
    expect(rolledRecordsOk(outcome)).toBe(true);
    expect(calls).toEqual(["install 0.12.29"]);
    expect(lines.filter((l) => l.level === "error")).toEqual([]);
  });

  it("with no stack config, a failed install.json write is the only failure named", async () => {
    const { d } = deps({
      stack: null,
      recordInstall: () => {
        throw new Error("403");
      },
    });
    const outcome = await recordRolledDigests(DIGESTS, "0.12.29", d);
    expect(rolledRecordsOk(outcome)).toBe(false);
    expect(unrecordedRecords(outcome)).toEqual(["install.json (403)"]);
  });

  it("an unknown release version is recorded as none, with a warning, not a failure", async () => {
    const { d, calls, lines } = deps();
    expect(rolledRecordsOk(await recordRolledDigests(DIGESTS, null, d))).toBe(true);
    expect(calls).toEqual(["install null", "stack"]);
    expect(lines.some((l) => l.level === "warn")).toBe(true);
  });
});
