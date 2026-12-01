// SPDX-License-Identifier: MPL-2.0

/**
 * The Live Edit composer's controls: Send is the one main action; extended
 * thinking is an on/off switch (`aria-pressed`) that saves per chat; the
 * "+ Reference module" dropdown is gone (a right-click on the page and the
 * @-mention list point the AI at a section).
 */

import { expect, test } from "@playwright/test";
import { archiveChat, clearLoginRateBucket, openOwnerChat } from "./helpers.js";

let chat: string | null = null;
test.beforeAll(clearLoginRateBucket);
test.afterAll(() => {
  if (chat) archiveChat(chat);
});

test("Thinking is a switch that saves in Live Edit; Send is the main action; no module dropdown", async ({
  page,
}) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL(/\/edit/, { timeout: 15_000 });
  chat = openOwnerChat(`e2e-composer-controls-${Date.now()}`);
  await page.goto(`/edit?chat=${chat}`);
  const composer = page.getByTestId("chat-composer");
  await expect(composer).toBeEnabled({ timeout: 15_000 });

  const actions = page.getByTestId("chat-composer-actions");
  await expect(actions.locator("select")).toHaveCount(0);
  await expect(page.getByText("Reference module")).toHaveCount(0);

  // A new chat starts with thinking on (migration 0171); the switch flips
  // it either way and the chat keeps what it was set to.
  const thinking = page.getByTestId("chat-extended-thinking-toggle");
  await expect(thinking).toHaveText("Thinking");
  const initial = await thinking.getAttribute("aria-pressed");
  expect(initial === "true" || initial === "false").toBe(true);
  const flipped = initial === "true" ? "false" : "true";
  // Live Edit has no action of its own for it: the switch must save to the
  // chat (it used to post to /edit, which answered 404, and flip back).
  const toggleAndSave = async () => {
    const saved = page.waitForResponse((r) => r.url().includes("?/set_extended_thinking"));
    await thinking.click();
    const response = await saved;
    expect(response.status()).toBe(200);
    expect(((await response.json()) as { type: string }).type).toBe("success");
  };
  await expect(thinking).toHaveAttribute("data-state", initial === "true" ? "on" : "off");
  await toggleAndSave();
  await expect(thinking).toHaveAttribute("aria-pressed", flipped);
  await expect(page.getByText(/Could not (enable|disable) extended thinking/)).toHaveCount(0);
  await page.reload();
  await expect(thinking).toHaveAttribute("aria-pressed", flipped, { timeout: 15_000 });
  await toggleAndSave();
  await expect(thinking).toHaveAttribute("aria-pressed", initial ?? "");
  await page.reload();
  await expect(thinking).toHaveAttribute("aria-pressed", initial ?? "", { timeout: 15_000 });

  // Send stays the main action: a submit button, not a switch.
  await composer.fill("Hello");
  const send = page.getByTestId("chat-send");
  await expect(send).toBeEnabled();
  await expect(send).toHaveAttribute("type", "submit");
  await expect(send).not.toHaveAttribute("aria-pressed", /.*/);
});
