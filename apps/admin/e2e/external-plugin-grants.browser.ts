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
  await expect(review).toContainText("Review: pending");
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
  await expect(review).toContainText("Review: active");
  await page.goto("/settings/skills");
  await expect(page.getByText(`Guide ${slug}`, { exact: true })).toBeVisible();
  await page.goto("/settings/plugins/installations");
  await review.getByRole("button", { name: "Revoke chat_runner_tools", exact: true }).click();
  await acceptConfirm(page);
  await expect(page.getByRole("status")).toContainText(
    "Access revoked. The plugin is disabled; its data is preserved.",
  );
  await expect(review).toContainText("Current plugin: disabled");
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
  await expect(review).toContainText("Review: pending");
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
  await expect(review).toContainText("Review: pending");
  const mails = review.getByTestId(`installation-mails-${slug}`);
  await expect(mails).toContainText(`News ${slug}`);
  await expect(mails).toContainText("To each person on a list the plugin keeps");
  // The cap the Owner approves with this exact package; the ledger holds it.
  await expect(review.getByTestId(`installation-mail-cap-${slug}`)).toContainText("250");
});
