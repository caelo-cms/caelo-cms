// SPDX-License-Identifier: MPL-2.0

import { expect, test } from "@playwright/test";
import { acceptConfirm, clearLoginRateBucket } from "./helpers.js";

// Every spec logs in as dev-owner from the same IP; the login limiter
// (5 per 5 min) would otherwise reject later specs in the batch.
test.beforeAll(clearLoginRateBucket);
test("Owner uploads a package, explicitly grants each capability, and revokes private access", async ({
  page,
}) => {
  const slug = `e2e-grants-${Date.now()}`;
  const toolName = `${slug.replaceAll("-", "_")}__read`;
  const manifest = {
    slug,
    version: "1.0.0",
    tier: 2,
    manifestFormat: 2,
    tables: {
      notes: {
        description: "notes.",
        columns: { body: "text" },
        direction: { adminOnly: { draft: true } },
      },
    },
    operations: ["read"],
    requestedCapabilities: ["chat_runner_tools", "companion_skills"],
    skills: [
      {
        slug: `${slug}-guide`,
        displayName: `Guide ${slug}`,
        description: "Read private notes",
        body: "Use the private notes tool in author chat.",
        allowlistedTools: [toolName],
      },
    ],
    capabilityReasons: {
      companion_skills: "Teach the authoring workflow",
      chat_runner_tools: "Read notes from author chat",
    },
    tools: [
      {
        name: toolName,
        description: "Read private notes",
        operationName: "read",
        inputJsonSchema: { type: "object", properties: {}, additionalProperties: false },
      },
    ],
  };
  const source = `export default {slug:"${slug}",version:"1.0.0",tier:2,operations:{read:async ctx=>ctx.adminQuery.list("notes")}};`;
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL(/\/edit/, { timeout: 15_000 });
  await page.goto("/settings/plugins/installations");
  // Every installation mutation rejects a missing session CSRF token before touching state.
  for (const action of ["stage", "approve", "retry", "revoke"]) {
    const status = await page.evaluate(async (name) => {
      const response = await fetch(`?/${name}`, { method: "POST", body: new FormData() });
      return response.status;
    }, action);
    expect(status).toBe(403);
  }
  await page.getByLabel("Plugin package (.json, .json.gz or .json.br)").setInputFiles({
    name: "notes.caelo-plugin.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ manifest, source })),
  });
  await page.getByRole("button", { name: "Submit package for review" }).click();
  const review = page.getByTestId(`installation-${slug}`);
  await expect(review).toContainText("Version 1.0.0 waiting for your review");
  await review.getByText("Review package source and manifest").click();
  await expect(review.locator("pre").nth(1)).toHaveText(source);
  // What the AI will be told about each tool is shown in plain text before approval.
  const toolList = review.getByTestId(`installation-tools-${slug}`);
  await expect(toolList).toContainText(toolName);
  await expect(toolList).toContainText("Read private notes");
  // So are the instructions the plugin would give the AI.
  const skillList = review.getByTestId(`installation-skills-${slug}`);
  await expect(skillList).toContainText(`Guide ${slug}`);
  await skillList.getByText("Full instructions").click();
  await expect(skillList).toContainText("Use the private notes tool in author chat.");
  // Its own tables need no grant (epic #1893): only the tools and the skill are asked for.
  const tools = review.getByRole("checkbox", { name: /chat_runner_tools/ });
  const companion = review.getByRole("checkbox", { name: /companion_skills/ });
  await expect(companion).not.toBeChecked();
  await expect(tools).not.toBeChecked();
  // Bypass browser required-field validation to prove server-side enforcement too.
  await review.locator("input[required]").evaluateAll((elements) =>
    elements.forEach((element) => {
      element.removeAttribute("required");
    }),
  );
  await tools.check();
  await review.getByRole("button", { name: "Approve selected access and activate" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Select every requested capability explicitly",
  );
  await tools.check();
  await companion.check();
  await review.getByRole("button", { name: "Approve selected access and activate" }).click();
  await expect(page.getByRole("status")).toContainText("Approved package is running.");
  await expect(review).toContainText("Running version 1.0.0.");
  await page.goto("/settings/skills");
  await expect(page.getByText(`Guide ${slug}`, { exact: true })).toBeVisible();
  await page.goto("/settings/plugins/installations");
  await review.getByRole("button", { name: "Revoke chat_runner_tools", exact: true }).click();
  await acceptConfirm(page);
  await expect(page.getByRole("status")).toContainText(
    "Access revoked. The plugin is disabled; its data is preserved.",
  );
  await expect(review).toContainText("installed but switched off");
  await page.goto("/settings/skills");
  await expect(page.getByText(`Guide ${slug}`, { exact: true })).toHaveCount(0);
});

test("an upload that asks for access no runtime-installed plugin can have is refused with the reason (#1729)", async ({
  page,
}) => {
  const slug = `e2e-unbrokered-${Date.now()}`;
  const manifest = {
    slug,
    version: "1.0.0",
    tier: 2,
    manifestFormat: 2,
    tables: {},
    operations: ["noop"],
    // Never offered to a runtime-installed plugin (#1729 Q7 A), whatever
    // capabilities are still planned.
    requestedCapabilities: ["url_slots"],
    capabilityReasons: { url_slots: "Shape every slug" },
    urlContributions: [{ slot: "slug-format" }],
  };
  const source = `export default {slug:"${slug}",version:"1.0.0",tier:2,operations:{noop:async()=>null}};`;
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL(/\/edit/, { timeout: 15_000 });
  await page.goto("/settings/plugins/installations");
  await page.getByLabel("Plugin package (.json, .json.gz or .json.br)").setInputFiles({
    name: "unbrokered.caelo-plugin.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ manifest, source })),
  });
  await page.getByRole("button", { name: "Submit package for review" }).click();
  await expect(page.getByRole("alert")).toContainText(
    'URL slot "slug-format" is not available to runtime-installed plugins',
  );
  // Nothing was staged, so there is nothing to approve.
  await expect(page.getByTestId(`installation-${slug}`)).toHaveCount(0);
});

test("the review shows the AI spending cap a package is approved with (#1729)", async ({
  page,
}) => {
  const slug = `e2e-ai-cap-${Date.now()}`;
  const manifest = {
    slug,
    version: "1.0.0",
    tier: 2,
    manifestFormat: 2,
    tables: {},
    operations: ["noop"],
    requestedCapabilities: ["ai_provider"],
    capabilityReasons: { ai_provider: "Summarise notes" },
    capabilityConstraints: { ai_provider: { maxDailyCostMicrocents: 500_000_000 } },
  };
  const source = `export default {slug:"${slug}",version:"1.0.0",tier:2,operations:{noop:async()=>null}};`;
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL(/\/edit/, { timeout: 15_000 });
  await page.goto("/settings/plugins/installations");
  await page.getByLabel("Plugin package (.json, .json.gz or .json.br)").setInputFiles({
    name: "ai-cap.caelo-plugin.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ manifest, source })),
  });
  await page.getByRole("button", { name: "Submit package for review" }).click();
  const review = page.getByTestId(`installation-${slug}`);
  await expect(review).toContainText("Version 1.0.0 waiting for your review");
  // The cap the Owner approves with this exact package, in dollars.
  await expect(review.getByTestId(`installation-ai-cap-${slug}`)).toContainText("$5.00");
});

test("the review shows a package's declared mails, who gets them and its daily mail cap (#1735)", async ({
  page,
}) => {
  const slug = `e2e-decl-mail-${Date.now()}`;
  const manifest = {
    slug,
    version: "1.0.0",
    tier: 2,
    manifestFormat: 2,
    tables: {},
    operations: ["noop"],
    requires: ["email"],
    requestedCapabilities: ["email"],
    capabilityReasons: { email: "Send the approved campaign" },
    capabilityConstraints: { email: { maxDailySends: 250 } },
    mails: {
      campaign: {
        description: "One approved campaign to one subscriber.",
        on: { send: true },
        to: { recipient: true },
        values: { body: { label: "Body", maxLength: 5000, html: true } },
        template: { subject: `News ${slug}`, text: ["{{values.body}}"] },
      },
    },
  };
  const source = `export default {slug:"${slug}",version:"1.0.0",tier:2,operations:{noop:async()=>null}};`;
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL(/\/edit/, { timeout: 15_000 });
  await page.goto("/settings/plugins/installations");
  await page.getByLabel("Plugin package (.json, .json.gz or .json.br)").setInputFiles({
    name: "declared-mail.caelo-plugin.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ manifest, source })),
  });
  await page.getByRole("button", { name: "Submit package for review" }).click();
  const review = page.getByTestId(`installation-${slug}`);
  await expect(review).toContainText("Version 1.0.0 waiting for your review");
  const mails = review.getByTestId(`installation-mails-${slug}`);
  await expect(mails).toContainText(`News ${slug}`);
  await expect(mails).toContainText("To each person on a list the plugin keeps");
  // The cap the Owner approves with this exact package; the ledger holds it.
  await expect(review.getByTestId(`installation-mail-cap-${slug}`)).toContainText("250");
});

test("an update is one entry with what it changes; the version it replaced moves to the history (#2047)", async ({
  page,
}) => {
  const slug = `e2e-update-${Date.now()}`;
  const manifest = (version: string) => ({
    slug,
    version,
    tier: 2,
    manifestFormat: 2,
    tables: {
      notes: {
        description: "notes.",
        columns: { body: "text" },
        direction: { adminOnly: { draft: true } },
      },
    },
    operations: ["read"],
    requestedCapabilities: ["companion_skills"],
    capabilityReasons: { companion_skills: "Teach the authoring workflow" },
    skills: [
      {
        slug: `${slug}-guide`,
        displayName: `Guide ${slug}`,
        description: "How to keep notes",
        body: "Keep notes short.",
        allowlistedTools: [],
      },
    ],
  });
  const source = (version: string, body: string) =>
    [
      `export default {slug:"${slug}",version:"${version}",tier:2,operations:{`,
      "  read: async (ctx) => {",
      `    ${body}`,
      "  },",
      "}};",
    ].join("\n");
  const upload = async (version: string, body: string) => {
    await page.getByLabel("Plugin package (.json, .json.gz or .json.br)").setInputFiles({
      name: `update-${version}.caelo-plugin.json`,
      mimeType: "application/json",
      buffer: Buffer.from(
        JSON.stringify({ manifest: manifest(version), source: source(version, body) }),
      ),
    });
    await page.getByRole("button", { name: "Submit package for review" }).click();
  };
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL(/\/edit/, { timeout: 15_000 });
  await page.goto("/settings/plugins/installations");

  await upload("1.0.0", 'return ctx.adminQuery.list("notes");');
  const entry = page.getByTestId(`installation-${slug}`);
  await expect(entry).toContainText("Not running: no version of it has been approved yet.");
  await entry.getByRole("checkbox", { name: /companion_skills/ }).check();
  await entry.getByRole("button", { name: "Approve selected access and activate" }).click();
  await expect(page.getByRole("status")).toContainText("Approved package is running.");
  await expect(entry.getByTestId(`installation-running-${slug}`)).toContainText(
    "Running version 1.0.0.",
  );

  // The AI improves the code; the manifest asks for nothing else.
  await page.goto("/settings/plugins/installations");
  await upload(
    "1.0.1",
    'const rows = await ctx.adminQuery.list("notes"); return rows.slice(0, 50);',
  );
  // Still one entry for the plugin, the running version unchanged.
  await expect(page.getByTestId(`installation-${slug}`)).toHaveCount(1);
  await expect(entry.getByTestId(`installation-running-${slug}`)).toContainText(
    "Running version 1.0.0.",
  );
  const waiting = entry.getByTestId(`installation-waiting-${slug}`);
  await expect(waiting).toContainText("Update to version 1.0.1 waiting for your review");
  const changes = entry.getByTestId(`installation-changes-${slug}`);
  await expect(changes).toContainText("What changes from version 1.0.0");
  // The version is identity, not a change: nothing else is declared differently.
  await expect(changes).toContainText("Only its code changes.");
  const diff = entry.getByTestId(`installation-code-diff-${slug}`);
  // The version in the definition and the one changed line of code.
  await expect(diff).toContainText("2 lines added, 2 removed");
  await diff.getByText("Code changes").click();
  // The new line and the one it replaced, marked; the lines around them unchanged.
  await expect(diff).toContainText(
    'const rows = await ctx.adminQuery.list("notes"); return rows.slice(0, 50);',
  );
  await expect(diff).toContainText('return ctx.adminQuery.list("notes");');
  await expect(diff.locator("span.bg-green-500\\/15")).toHaveCount(2);
  await expect(diff.locator("span.bg-red-500\\/15")).toHaveCount(2);

  await waiting.getByRole("checkbox", { name: /companion_skills/ }).check();
  await waiting.getByRole("button", { name: "Approve selected access and activate" }).click();
  await expect(page.getByRole("status")).toContainText("Approved package is running.");
  await expect(entry.getByTestId(`installation-running-${slug}`)).toContainText(
    "Running version 1.0.1.",
  );
  await expect(entry.getByTestId(`installation-waiting-${slug}`)).toHaveCount(0);
  // 1.0.0 is in the history, approvable only as an explicit way back.
  const history = entry.getByTestId(`installation-history-${slug}`);
  await expect(history).toContainText("Earlier versions (1)");
  await history.getByText("Earlier versions (1)").click();
  await expect(history).toContainText("Version 1.0.0");
  await expect(history).toContainText("replaced since");
  await expect(
    history.getByRole("button", { name: "Approve selected access and activate" }),
  ).toHaveCount(0);
  await history.getByText("Go back to this version").click();
  await expect(
    history.getByRole("button", { name: "Approve access and go back to version 1.0.0" }),
  ).toBeVisible();
});
