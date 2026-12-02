// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1154 — one path to live. Nothing reaches production except through
 * a human Publish live (or an Owner-initiated production build). Two guards
 * hold that:
 *
 * - the ops: `deploy.trigger` / `deploy.promote` refuse every non-human
 *   production request (covered by deploy.integration.test.ts);
 * - this test: the code that may start a build, and the code that may
 *   publish one, are exact, reviewed lists. Every entry is a human's request
 *   (a form action, an approved proposal applied as its approver, a
 *   publish-anyway decision) or builds staging only. A new caller — a
 *   background worker, a scheduler tick, a plugin hook — fails here until
 *   someone decides it belongs, and the op-level refusal still stops it from
 *   building production. The lists shrink, never grow by accident: #1812
 *   took the editor's `?/publishToProduction` (a production build of the
 *   pages a chat touched, which took every other page offline) off the
 *   build list; the editor only publishes the staged build now.
 *
 * And the automatic redeploy's trigger does not come back: no admin source
 * polls `audit_events` on a timer.
 *
 * #1550 — Go live now is the one path past Publish live for a redirect: a
 * human's click with the Publish live permission (Settings → Redirects), or
 * the approval of the AI's card, run as the approving human. Its callers are
 * pinned the same way; scripts/no-draft-live-writes.test.ts pins the rest of
 * what writes the live redirects.
 *
 * The one thing the scheduler tick may publish is plugin data (#1155, #1140):
 * the plugin-data build republishes the LIVE build with fresher plugin-owned
 * bake regions and nothing else. It never starts the generator over cms_admin, never
 * calls the deploy ops above, and is the only caller of the publisher's
 * `publishPluginData` — pinned below.
 *
 * Pure static scan over the workspace sources (tests, e2e suites and build
 * output excluded), in the style of scripts/codeql-workflow.test.ts.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");

/**
 * A call that starts a build or a publish: the op name followed by its input
 * object (`execute(…, "deploy.trigger", { … })`, `executeBuild(…)`), a build
 * order for the carrier (`carryBuild(…, { kind: "deploy.trigger", … })`), or
 * the op's handler run directly. A bare "deploy.trigger" is also a
 * permission name, so the string alone does not count.
 */
const callOf = (op: "trigger" | "promote" | "(trigger|promote)", handler: string) =>
  new RegExp(
    `["'\`]deploy\\.${op}["'\`]\\s*,\\s*\\{|\\bkind:\\s*["'\`]deploy\\.${op}["'\`]|\\b${handler}\\.handler\\b`,
  );
const DEPLOY_CALL = callOf("(trigger|promote)", "(triggerDeployOp|promoteDeployOp)");
/** A call that starts a build (`deploy.trigger`). */
const BUILD_CALL = callOf("trigger", "triggerDeployOp");
/** A call that publishes a staged build (`deploy.promote`). */
const PUBLISH_CALL = callOf("promote", "promoteDeployOp");

/**
 * #1550 — a call of Go live now: the op (or its approval executor) with its
 * input object, or a handler run directly.
 */
const GO_LIVE_CALL =
  /["'`]redirects\.(go_live_now|execute_go_live)["'`]\s*,\s*\{|\b(goLiveNowOp|executeGoLiveOp)\.handler\b/;

/** Every source that may put a redirect live without Publish live, and why it may. */
const GO_LIVE_CALLERS: Record<string, string> = {
  "apps/admin/src/lib/server/redirect-proposals.ts":
    "Settings → Redirects' form actions: the Go live now button, the form's Now choice and the Approve of the AI's card",
  "packages/admin-core/src/ai/tools/gated-tools.ts":
    "the in-chat Approve of an external redirect asked live now, run as the approving human",
};

/** Every source that may start a build (`deploy.trigger`), and why it may. */
const BUILD_CALLERS: Record<string, string> = {
  "apps/admin/src/routes/(authed)/settings/deployments/+page.server.ts":
    "Settings → Deployments form actions: the Owner's own production build",
  "apps/admin/src/routes/(authed)/content/pages/+page.server.ts":
    "the pages list's Stage button (a human request)",
  "packages/admin-core/src/stage/stage-chats.ts": "the Stage flow: builds staging only",
  "packages/admin-core/src/build-carrier/run-order.ts":
    "the build carrier's `run` (#1574): runs only the build a request above ordered, as that request's caller (so the ops' refusal of every non-human production request still decides); the tick never starts an order — one whose carrier never started is given up",
  "packages/admin-core/src/ai/tools/deploy-staging.ts":
    "the AI's deploy_staging tool: staging only (refuses production before calling)",
};

/** Every source that may publish a staged build (`deploy.promote`), and why it may. */
const PUBLISH_CALLERS: Record<string, string> = {
  "apps/admin/src/routes/(authed)/settings/deployments/+page.server.ts":
    "Settings → Deployments form actions: the Owner's own promote",
  "apps/admin/src/routes/(authed)/content/pages/+page.server.ts":
    "the pages list's Publish live button (a human request)",
  "apps/admin/src/routes/(authed)/edit/+page.server.ts":
    "the editor toolbar's Publish live (a human request)",
  "packages/admin-core/src/ops/deploy_pending.ts":
    "deploy.execute_proposal: an approved propose_deploy_promote, applied as the approving human",
  "packages/admin-core/src/ops/quality/gate.ts":
    "quality_audits.publish_anyway: a human's recorded decision to publish over a failed check",
  "packages/admin-core/src/build-carrier/run-order.ts":
    "the build carrier's `run` (#1574): runs only the publish a request above ordered, as that request's caller",
};

const SOURCE_ROOTS = ["apps", "packages"];
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".svelte-kit",
  "__tests__",
  "e2e",
  "e2e-livedit",
]);

function isSource(file: string): boolean {
  if (!/\.(ts|svelte)$/.test(file) || file.endsWith(".d.ts")) return false;
  return !/\.(test|bench|browser)\.ts$/.test(file);
}

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (isSource(path)) out.push(path);
  }
  return out;
}

const ALL_SOURCES = SOURCE_ROOTS.flatMap((root) => sources(resolve(REPO_ROOT, root))).map(
  (path) => ({ path: relative(REPO_ROOT, path), text: readFileSync(path, "utf8") }),
);

describe("no automatic caller starts a production build (#1154)", () => {
  it("scans the real workspace", () => {
    // A walker that silently stopped would pass vacuously.
    expect(ALL_SOURCES.length).toBeGreaterThan(500);
    expect(ALL_SOURCES.some((s) => s.path === "packages/admin-core/src/ops/deploy.ts")).toBe(true);
  });

  it("only the reviewed, human-driven or staging-only sources start a build or a publish", () => {
    const callers = (call: RegExp) =>
      ALL_SOURCES.filter(
        (s) => s.path !== "packages/admin-core/src/ops/deploy.ts" && call.test(s.text),
      )
        .map((s) => s.path)
        .sort();
    expect(callers(BUILD_CALL)).toEqual(Object.keys(BUILD_CALLERS).sort());
    expect(callers(PUBLISH_CALL)).toEqual(Object.keys(PUBLISH_CALLERS).sort());
    // Every source that calls either op is on one of the lists.
    expect(callers(DEPLOY_CALL)).toEqual(
      [...new Set([...Object.keys(BUILD_CALLERS), ...Object.keys(PUBLISH_CALLERS)])].sort(),
    );
  });

  it("#1812: the editor publishes the staged build and builds nothing", () => {
    const edit = ALL_SOURCES.find(
      (s) => s.path === "apps/admin/src/routes/(authed)/edit/+page.server.ts",
    );
    expect(edit).toBeDefined();
    expect(BUILD_CALL.test(edit?.text ?? "")).toBe(false);
    expect(PUBLISH_CALL.test(edit?.text ?? "")).toBe(true);
    expect(edit?.text).not.toContain("publishToProduction");
  });

  it("would catch a worker that builds production", () => {
    const worker = `setInterval(() => execute(registry, adapter, SYSTEM, "deploy.trigger", { targetName: "production" }), 1000);`;
    expect(DEPLOY_CALL.test(worker)).toBe(true);
    expect(BUILD_CALL.test(worker)).toBe(true);
    expect(PUBLISH_CALL.test(worker)).toBe(false);
    // A build ordered for the build carrier (#1574) is a build too.
    const order = `await carryBuild(deps, SYSTEM, { kind: "deploy.trigger", input: { targetName: "production" } });`;
    expect(BUILD_CALL.test(order)).toBe(true);
    expect(DEPLOY_CALL.test(order)).toBe(true);
    expect(PUBLISH_CALL.test(`carryBuild(d, c, { kind: 'deploy.promote', input })`)).toBe(true);
    expect(DEPLOY_CALL.test(`await promoteDeployOp.handler(ctx, input, tx);`)).toBe(true);
    // Permission checks name the same string and are not calls.
    expect(DEPLOY_CALL.test(`requirePermission(locals, "deploy.trigger");`)).toBe(false);
  });

  it("only a human's click or approval puts a redirect live without Publish live (#1550)", () => {
    const callers = ALL_SOURCES.filter(
      (s) =>
        s.path !== "packages/admin-core/src/ops/redirects_release.ts" && GO_LIVE_CALL.test(s.text),
    )
      .map((s) => s.path)
      .sort();
    expect(callers).toEqual(Object.keys(GO_LIVE_CALLERS).sort());
    expect(
      GO_LIVE_CALL.test(`await execute(r, a, SYSTEM, "redirects.go_live_now", { fromPaths });`),
    ).toBe(true);
    expect(
      GO_LIVE_CALL.test(`holdsApproverPermission(locals, registry, "redirects.execute_go_live")`),
    ).toBe(false);
  });

  it("no background worker the admin starts calls the deploy ops", () => {
    const hooks = ALL_SOURCES.find((s) => s.path === "apps/admin/src/hooks.server.ts");
    expect(hooks).toBeDefined();
    expect(DEPLOY_CALL.test(hooks?.text ?? "")).toBe(false);
    const workers = ALL_SOURCES.filter((s) => /setInterval\s*\(/.test(s.text));
    expect(workers.length).toBeGreaterThan(5);
    const deploying = workers
      .filter((s) => DEPLOY_CALL.test(s.text) || GO_LIVE_CALL.test(s.text))
      .map((s) => s.path);
    expect(deploying).toEqual([]);
  });

  it("no source polls audit_events on a timer (the automatic redeploy's trigger)", () => {
    const polling = ALL_SOURCES.filter(
      (s) => /setInterval\s*\(/.test(s.text) && /\bFROM\s+audit_events\b/i.test(s.text),
    ).map((s) => s.path);
    expect(polling).toEqual([]);
  });

  it("only the plugin-data build publishes plugin data, and it renders nothing from cms_admin (#1155)", () => {
    const BUILD = "packages/admin-core/src/plugin-data/build.ts";
    const publishers = ALL_SOURCES.filter((s) => /\.publishPluginData\s*\(/.test(s.text)).map(
      (s) => s.path,
    );
    expect(publishers).toEqual([BUILD]);
    const build = ALL_SOURCES.find((s) => s.path === BUILD)?.text ?? "";
    // Its input is the live build's files, never a render of main.
    for (const forbidden of [
      /\brunGenerator\b/,
      /\bgenerateSite\b/,
      /static-generator\/src\/cli/,
      /\bpromoteToProduction\b/,
      /\bpublishLiveBuild\b/,
      /\bpublishStaging\b/,
      DEPLOY_CALL,
      // #1495 — neither do its regions take a URL from main: stored settings
      // and page rows hold what nobody published.
      /\bsite_defaults\b/,
      /\bcurrent_path\b/,
      /\bcanonical_url\b/,
      /\blocalBuildPluginServices\b/,
      // #1550 — nor does it apply a pending redirect change: it pushes the
      // live table as it is.
      /\breleaseRedirectChanges\b/,
      /\bpending_redirects\b/,
      GO_LIVE_CALL,
    ]) {
      expect(forbidden.test(build)).toBe(false);
    }
    // The tick runs that op and nothing that builds the site.
    const worker = ALL_SOURCES.find(
      (s) => s.path === "packages/admin-core/src/plugin-data/worker.ts",
    );
    expect(worker?.text).toContain('"deploy.build_plugin_data"');
    expect(DEPLOY_CALL.test(worker?.text ?? "")).toBe(false);
  });

  it("the scheduler tick (#1140) starts no build or publish; its plugin-data task is the build's one caller", () => {
    const tick = ALL_SOURCES.filter(
      (s) =>
        s.path.startsWith("packages/admin-core/src/scheduler/") ||
        s.path === "apps/admin/src/lib/server/scheduler.ts" ||
        s.path === "apps/admin/src/routes/api/internal/scheduler/tick/+server.ts",
    );
    expect(tick.map((s) => s.path)).toContain("packages/admin-core/src/scheduler/core-tasks.ts");
    expect(
      tick.filter((s) => DEPLOY_CALL.test(s.text) || GO_LIVE_CALL.test(s.text)).map((s) => s.path),
    ).toEqual([]);
    const callers = ALL_SOURCES.filter(
      (s) =>
        /\brunPluginDataBuildIfDue\s*\(/.test(s.text) &&
        s.path !== "packages/admin-core/src/plugin-data/worker.ts",
    ).map((s) => s.path);
    expect(callers).toEqual(["packages/admin-core/src/scheduler/core-tasks.ts"]);
  });

  it("only a human's release moves what live visitors are served of the plugin data (#1329)", () => {
    // The live database's release sections (the plugin registry, each
    // plugin's published rows) come from the frozen state the live pointer
    // names. Exactly these sources may move it: Publish live, an Owner's
    // production build, a rollback.
    const DEFINITION = "packages/migrations/src/public-projection.ts";
    const movers = ALL_SOURCES.filter(
      (s) => s.path !== DEFINITION && /\bpointLiveRelease\s*\(/.test(s.text),
    )
      .map((s) => s.path)
      .sort();
    expect(movers).toEqual([
      "packages/admin-core/src/ops/deploy-promote.ts",
      "packages/admin-core/src/ops/deploy-rollback.ts",
      "packages/admin-core/src/ops/deploy-trigger.ts",
    ]);
    // The state is frozen only when a build reads the site (the Stage or
    // production build's first step); the drain and the boot publish never
    // read the main line's release sections.
    const freezers = ALL_SOURCES.filter(
      (s) => s.path !== DEFINITION && /\bfreezeRelease\s*\(/.test(s.text),
    ).map((s) => s.path);
    expect(freezers).toEqual(["packages/admin-core/src/ops/deploy-trigger.ts"]);
    const projection = ALL_SOURCES.find((s) => s.path === DEFINITION)?.text ?? "";
    // Its definition and its one call, in freezeRelease.
    expect(projection.match(/\breadCurrentRelease\s*\(/g)).toHaveLength(2);
    // The test-only release (freeze + point both + publish) has no
    // production caller.
    const testOnly = ALL_SOURCES.filter((s) =>
      /\b(releaseMainLineForTests|releaseProjectionForTests)\s*\(/.test(s.text),
    ).map((s) => s.path);
    expect(testOnly.sort()).toEqual(["packages/admin-core/src/public-projection.ts", DEFINITION]);
  });

  it("the redeploy orchestrator package is gone", () => {
    expect(ALL_SOURCES.some((s) => s.path.startsWith("packages/redeploy-orchestrator/"))).toBe(
      false,
    );
  });
});
