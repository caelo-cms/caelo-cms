// SPDX-License-Identifier: MPL-2.0

/**
 * Live Edit's plugin workflow chips (#519): a new chat offers the workflows
 * of a plugin the Owner activated in the last 14 days until a chat used
 * them, three at most, newest first; a site whose plugins are all long
 * active opens its chats without them.
 *
 * Runs in the `workflow-chips` project, alone: the chips a new chat shows
 * depend on every other plugin activation, and the long-active case
 * backdates every plugin skill (restored in afterAll).
 */

import { expect, type Page, test } from "@playwright/test";
import {
  acceptConfirm,
  archiveChat,
  attachTestProviderHeader,
  clearLoginRateBucket,
  clearTestProvider,
  openOwnerChat,
  registerTestProvider,
  runBunInline,
} from "./helpers.js";

const BASE = `http://localhost:${process.env.CAELO_E2E_PORT ?? "4173"}`;
const PROVIDER = `workflow-chips-${Date.now()}`;
const chats: string[] = [];
/** Every plugin skill's activation as it was, restored in afterAll. */
let savedActivations: string | null = null;

test.beforeAll(clearLoginRateBucket);
test.afterAll(async () => {
  for (const chat of chats) archiveChat(chat);
  if (savedActivations) restoreActivations(savedActivations);
  await clearTestProvider(BASE, PROVIDER);
});

/** Moves every plugin skill's activation `days` back; returns what it was. */
function backdateEveryPluginSkill(days: number): string {
  return runBunInline(
    `
    import { SQL } from "bun";
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    const saved = await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const rows = await tx\`
        SELECT slug, activated_at FROM skills
        WHERE plugin_owner_slug IS NOT NULL AND activated_at IS NOT NULL\`;
      await tx\`
        UPDATE skills SET activated_at = now() - make_interval(days => \${Number(process.env.DAYS)})
        WHERE plugin_owner_slug IS NOT NULL AND activated_at IS NOT NULL\`;
      return rows.map((r) => ({ slug: r.slug, at: new Date(r.activated_at).toISOString() }));
    });
    await sql.end();
    process.stdout.write(JSON.stringify(saved));
    `,
    { DAYS: String(days) },
  );
}

function restoreActivations(saved: string): void {
  runBunInline(
    `
    import { SQL } from "bun";
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      for (const { slug, at } of JSON.parse(process.env.SAVED)) {
        await tx\`UPDATE skills SET activated_at = \${at}::timestamptz WHERE slug = \${slug}\`;
      }
    });
    await sql.end();
    `,
    { SAVED: saved },
  );
}

/** A new, empty chat of dev-owner, open in Live Edit. */
async function openNewChat(page: Page, title: string): Promise<void> {
  const chat = openOwnerChat(title);
  chats.push(chat);
  await page.goto(`/edit?chat=${chat}`);
  await expect(page.getByTestId("chat-composer")).toBeEnabled({ timeout: 15_000 });
}

test("a new chat offers a just-activated plugin's workflow until a chat used it, never a long-active one", async ({
  context,
  page,
}) => {
  const slug = `e2e-chips-${Date.now()}`;
  const skillSlug = `${slug}-guide`;
  const displayName = `Plan a reading list ${slug}`;
  const manifest = {
    slug,
    version: "1.0.0",
    tier: 2,
    manifestFormat: 2,
    tables: {},
    operations: ["noop"],
    requestedCapabilities: ["companion_skills"],
    skills: [
      {
        slug: skillSlug,
        displayName,
        description: "Plan reading lists with the operator",
        body: "Ask which books the reader likes, then plan the list.",
        allowlistedTools: [],
      },
    ],
    capabilityReasons: { companion_skills: "Offer the reading-list workflow" },
  };
  const source = `export default {slug:${JSON.stringify(slug)},version:"1.0.0",tier:2,operations:{noop:async()=>null}};`;

  // The click's turn: the AI loads the workflow's skill, then answers.
  await registerTestProvider(BASE, PROVIDER, [
    [
      {
        kind: "tool-call",
        id: `tc-load-${Date.now()}`,
        name: "load_skill",
        arguments: { slugs: [skillSlug] },
      },
      { kind: "usage", inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
      { kind: "done", stopReason: "tool_use" },
    ],
    [
      { kind: "text-delta", text: "Which books do you like?" },
      { kind: "usage", inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
      { kind: "done", stopReason: "end_turn" },
    ],
  ]);
  await attachTestProviderHeader(context, PROVIDER);

  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL(/\/edit/, { timeout: 15_000 });

  await page.goto("/settings/plugins/installations");
  await page.getByLabel("Plugin package (.json, .json.gz or .json.br)").setInputFiles({
    name: "chips.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ manifest, source })),
  });
  await page.getByRole("button", { name: "Submit package for review" }).click();
  const review = page.getByTestId(`installation-${slug}`);
  await review.getByRole("checkbox", { name: /companion_skills/ }).check();
  await review.getByRole("button", { name: "Approve selected access and activate" }).click();
  await expect(page.getByRole("status")).toContainText("Approved package is running.");

  // 1. Just activated: the workflow is the newest chip, of three at most.
  await openNewChat(page, `e2e-chips-fresh-${slug}`);
  const chips = page.locator('[data-testid="chat-first-run-suggestions"] [data-kind="workflow"]');
  await expect(chips.first()).toHaveText(displayName);
  expect(await chips.count()).toBeLessThanOrEqual(3);

  // 2. Used: clicking it sends the operator's goal, the AI loads the skill,
  // and the next new chat no longer offers it.
  await chips.first().click();
  await expect(
    page.getByText(`Help me with “${displayName}”. First ask what I want to achieve.`),
  ).toBeVisible();
  await expect(page.getByText("Which books do you like?")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("chat-turn-status")).toHaveAttribute("data-turn-state", "idle");
  await openNewChat(page, `e2e-chips-used-${slug}`);
  await expect(page.getByRole("button", { name: displayName, exact: true })).toHaveCount(0);

  // 3. A site whose plugins are all long active: a new chat offers no
  // workflow (a site without pages still offers its three entry points).
  savedActivations = backdateEveryPluginSkill(15);
  await openNewChat(page, `e2e-chips-old-${slug}`);
  await expect(page.locator('[data-kind="workflow"]')).toHaveCount(0);

  // Leave no fresh plugin behind for the specs after this one.
  await page.goto("/settings/plugins/installations");
  await review.getByRole("button", { name: "Revoke companion_skills", exact: true }).click();
  await acceptConfirm(page);
  await expect(page.getByRole("status")).toContainText("Access revoked.");
});
