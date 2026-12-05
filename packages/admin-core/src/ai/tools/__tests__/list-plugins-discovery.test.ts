// SPDX-License-Identifier: MPL-2.0

/**
 * #1008 — list_plugins names the plugins found on disk that could not be
 * verified. They have no `plugins` row (they are not installed), so the
 * table cannot show them; the tool appends them with the fix, so the AI
 * can explain why a plugin the operator expects is missing. Stub op, same
 * harness shape as domain-hosting-status.test.ts.
 */

import { describe, expect, it } from "bun:test";
import {
  type DatabaseAdapter,
  defineOperation,
  type OperationDefinition,
  OperationRegistry,
} from "@caelo-cms/query-api";
import { type ExecutionContext, ok } from "@caelo-cms/shared";
import { z } from "zod";
import type { ToolContext } from "../dispatch.js";
import { describeDiscoveryFailures, healthProblem, listPluginsTool } from "../list-plugins.js";

const AI: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-0000000000a1",
  actorKind: "ai",
  requestId: "list-plugins-discovery-test",
};

function harness(value: unknown): ToolContext {
  const registry = new OperationRegistry();
  registry.register(
    defineOperation({
      name: "plugins.list",
      readScope: "request",
      actorScope: ["human", "ai", "system"],
      database: "cms_admin",
      input: z.any(),
      output: z.any(),
      handler: async () => ok(value) as never,
    }),
  );
  const adapter = {
    runOperation: (op: OperationDefinition, ctx: ExecutionContext, input: unknown) =>
      op.handler(ctx, input, {} as never),
  } as unknown as DatabaseAdapter;
  return { adapter, registry } as ToolContext;
}

const FAILURE = {
  slug: "forms",
  phase: "verify",
  errorClass: "core",
  message: "manifest signature does not verify",
  occurrences: 3,
  firstSeenAt: "2026-10-23T08:00:00.000Z",
  lastSeenAt: "2026-10-23T09:00:00.000Z",
  report: "sent",
};

describe("list_plugins — plugins found but not verified", () => {
  it("describeDiscoveryFailures says nothing when there are none", () => {
    expect(describeDiscoveryFailures([])).toBeNull();
  });

  it("names each failure, that it is not installed, and the fix", () => {
    const text = describeDiscoveryFailures([FAILURE]) ?? "";
    expect(text).toContain("NOT installed (1)");
    expect(text).toContain("- forms: verify, core, 3x, last 2026-10-23T09:00:00.000Z");
    expect(text).toContain("manifest signature does not verify");
    expect(text).toContain("signed again");
  });

  it("appends them to the tool result, also when no plugin is installed", async () => {
    const r = await listPluginsTool.handler(
      AI,
      {} as never,
      harness({ plugins: [], discoveryFailures: [FAILURE] }),
    );
    expect(r.ok).toBe(true);
    expect(r.content).toContain("No plugins installed on this site.");
    expect(r.content).toContain("- forms: verify");
  });

  it("shows which plugins a plugin requires and which active ones require it", async () => {
    const health = {
      state: "running",
      awaitingCapabilities: [],
      awaitingRelease: false,
      awaitingManifestDigest: null,
      problem: null,
      unscheduledWorkers: [],
    };
    const r = await listPluginsTool.handler(
      AI,
      {} as never,
      harness({
        plugins: [
          {
            slug: "consent-manager",
            version: "0.1.0",
            status: "active",
            tier: 1,
            health,
            requiresPlugins: [],
            requiredBy: ["ratings"],
          },
          {
            slug: "ratings",
            version: "1.0.0",
            status: "active",
            tier: 1,
            health,
            requiresPlugins: ["consent-manager"],
            requiredBy: [],
          },
        ],
        discoveryFailures: [],
      }),
    );
    expect(r.ok).toBe(true);
    expect(r.content).toContain("requires");
    expect(r.content).toContain("required_by");
    expect(r.content).toMatch(/consent-manager.*ratings/);
    expect(r.content).toMatch(/ratings.*consent-manager/);
  });

  it("names the capabilities an active plugin waits for and where to approve them (#1306)", async () => {
    expect(
      healthProblem({
        state: "awaiting_approval",
        awaitingCapabilities: ["change_journal", "list_types"],
        awaitingRelease: false,
        awaitingManifestDigest: "abc",
        problem: null,
        consumerBackoff: null,
        unscheduledWorkers: [],
      }),
    ).toBe(
      "awaits Owner approval (propose_approve_plugin_release, manifestDigest abc): its release asks for capabilities the Owner has not approved (change_journal, list_types)",
    );
    // #1332 — a changed manifest waits the same way, with no new capability.
    expect(
      healthProblem({
        state: "awaiting_approval",
        awaitingCapabilities: [],
        awaitingRelease: true,
        awaitingManifestDigest: null,
        problem: null,
        consumerBackoff: null,
        unscheduledWorkers: [],
      }),
    ).toContain("changes what it declares");
    // #1390 — a running plugin whose change consumer backs off says so.
    expect(
      healthProblem({
        state: "running",
        awaitingCapabilities: [],
        awaitingRelease: false,
        awaitingManifestDigest: null,
        problem: null,
        consumerBackoff: { consecutiveFailures: 3, nextRetryAt: "2026-11-03T10:00:04.000Z" },
        unscheduledWorkers: [],
      }),
    ).toBe("change consumer failed 3x, retried at 2026-11-03T10:00:04.000Z (get_plugin)");
    // #1728 — a worker off the schedule is named for as long as it is off.
    expect(
      healthProblem({
        state: "running",
        awaitingCapabilities: [],
        awaitingRelease: false,
        awaitingManifestDigest: null,
        problem: null,
        consumerBackoff: null,
        unscheduledWorkers: [
          {
            workerName: "weekly_digest",
            cron: "0 0 * * SUN6",
            reason: "CronPattern: Syntax error, a month or day name has to stand alone ('SUN6')",
          },
        ],
      }),
    ).toBe(
      "worker weekly_digest off the schedule: its cron \"0 0 * * SUN6\" does not parse (CronPattern: Syntax error, a month or day name has to stand alone ('SUN6')); the plugin's other workers run, this one only after a release fixes the pattern",
    );
    // #1845 — a running plugin whose release declares removed fields says
    // what it lacks and that Publish live refuses, for as long as it does.
    expect(
      healthProblem({
        state: "running",
        awaitingCapabilities: [],
        awaitingRelease: false,
        awaitingManifestDigest: null,
        problem: null,
        consumerBackoff: null,
        unscheduledWorkers: [],
        runsWithout: {
          declarations: ["changeConsumer"],
          reason: "its approved release declares …",
        },
      }),
    ).toBe("Publish live refuses: its approved release declares …");
    const r = await listPluginsTool.handler(
      AI,
      {} as never,
      harness({
        plugins: [
          {
            slug: "international-site",
            version: "0.11.6",
            status: "active",
            tier: 1,
            health: {
              state: "awaiting_approval",
              awaitingCapabilities: ["change_journal"],
              awaitingRelease: false,
              awaitingManifestDigest: null,
              problem: null,
              unscheduledWorkers: [],
            },
            requiresPlugins: [],
            requiredBy: [],
          },
        ],
        discoveryFailures: [],
      }),
    );
    expect(r.content).toMatch(
      /international-site.*awaiting_approval.*awaits Owner approval \(propose_approve_plugin_release, manifestDigest null\): its release asks for capabilities the Owner has not approved \(change_journal\)/,
    );
  });

  it("adds nothing when every plugin found verified", async () => {
    const r = await listPluginsTool.handler(
      AI,
      {} as never,
      harness({ plugins: [], discoveryFailures: [] }),
    );
    expect(r.content).toBe("No plugins installed on this site.");
  });
});
