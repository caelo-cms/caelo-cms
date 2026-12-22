// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — a visitor comments and rates in a real browser. The site is
 * `apps/api-gateway/e2e/comments-ratings-site.ts`: a page built by the real
 * static generator with copies of the comments and ratings module
 * templates, one approved comment and the page's rating rendered into the
 * HTML as page data, the plugins' runtimes linked as on a live build, and
 * the real gateway on its own database identity.
 *
 *   1. The approved comment and the rating are in the HTML (crawlers read
 *      them); nothing reads them at runtime.
 *   2. The visitor writes a comment: the form shows its busy message while
 *      the proof-of-work and the request run, then the module's thanks; the
 *      comment waits outside with page, name and text.
 *   3. The rating's script loads only once the visitor allowed functional
 *      cookies (ratings declares the visitor-id purpose): until then the
 *      stars stay hidden. Once it runs, a click sends the vote, busy first.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const FIXTURE = resolve(REPO_ROOT, "apps/api-gateway/e2e/comments-ratings-site.ts");

// One fixture process owns the shared database.
test.describe.configure({ mode: "serial" });

let proc: ChildProcess | null = null;
let origin = "";
let pagePath = "";

test.beforeAll(async () => {
  for (const name of [
    "ADMIN_DATABASE_URL",
    "PUBLIC_ADMIN_DATABASE_URL",
    "PUBLIC_DATABASE_URL",
    "PUBLIC_STAGING_ADMIN_DATABASE_URL",
  ]) {
    if (!process.env[name]) throw new Error(`${name} is required (see ci.yml e2e)`);
  }
  const child = spawn("bun", ["--no-env-file", FIXTURE], {
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: "development",
      ADMIN_DATABASE_URL: process.env.ADMIN_DATABASE_URL,
      PUBLIC_ADMIN_DATABASE_URL: process.env.PUBLIC_ADMIN_DATABASE_URL,
      PUBLIC_DATABASE_URL: process.env.PUBLIC_DATABASE_URL,
      PUBLIC_STAGING_ADMIN_DATABASE_URL: process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL,
      // The browser talks to the fixture directly: no proxy in front.
      CAELO_TRUSTED_PROXY_HOPS: "0",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  proc = child;
  const ready = await new Promise<string>((done, fail) => {
    const timer = setTimeout(
      () => fail(new Error("comments/ratings site fixture not ready in 120s")),
      120_000,
    );
    child.once("exit", (code) => {
      clearTimeout(timer);
      fail(new Error(`comments/ratings site fixture exited (${code})`));
    });
    createInterface({ input: child.stdout as NodeJS.ReadableStream }).on("line", (line) => {
      if (!line.startsWith("READY ")) return;
      clearTimeout(timer);
      done(line);
    });
  });
  const [, port, path] = ready.split(" ");
  origin = `http://127.0.0.1:${port}`;
  pagePath = path ?? "/";
});

test.afterAll(async () => {
  const child = proc;
  if (!child || child.exitCode !== null) return;
  await new Promise<void>((done) => {
    child.once("exit", () => done());
    child.kill("SIGTERM");
  });
});

interface Waiting {
  comments: { page_id: string; author_name: string; content: string }[];
  votes: { page_id: string; score: number }[];
}

async function waiting(page: Page): Promise<Waiting> {
  const res = await page.request.get(`${origin}/__e2e/waiting`);
  return res.json();
}

test("the approved comment and the rating are in the page's HTML", async ({ page }) => {
  const reads: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/plugin/")) reads.push(r.url());
  });
  const res = await page.request.get(`${origin}${pagePath}`);
  const html = await res.text();
  expect(html).toContain("Lovely recipe.");
  expect(html).toMatch(/class="rating-average">4\.3</);
  await page.goto(`${origin}${pagePath}`);
  await expect(page.getByText("Lovely recipe.")).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect(reads).toEqual([]);
});

test("the visitor writes a comment: busy while it is sent, then the thanks", async ({ page }) => {
  test.setTimeout(60_000);
  const warnings: string[] = [];
  page.on("console", (m) => {
    // The comments runtime's own warnings (the site has no consent banner,
    // which the consent provider says on its own).
    if (m.text().startsWith("[caelo-comments]")) warnings.push(m.text());
  });
  await page.goto(`${origin}${pagePath}`);
  const form = page.locator("form[data-comment-form]");
  // Shipped hidden; the runtime shows it once it can send it.
  await expect(form).toBeVisible();
  await page.getByLabel("Your name").fill("Grace");
  await page.getByLabel("Your comment").fill("Can I use butter instead?");
  // #1864 — a slow answer, so the visitor's wait can be seen.
  await page.route("**/api/plugin/comments/submit", async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  const send = page.getByRole("button", { name: "Send comment" });
  await send.click();
  await expect(page.getByText("Sending your comment…")).toBeVisible();
  await expect(send).toBeDisabled();
  await expect(form).toHaveAttribute("aria-busy", "true");

  await expect(
    page.getByText("Thank you. Your comment appears here once it has been approved."),
  ).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Sending your comment…")).toBeHidden();
  await expect(send).toBeEnabled();
  await expect(page.getByLabel("Your comment")).toHaveValue("");
  expect(warnings).toEqual([]);

  const { comments } = await waiting(page);
  expect(comments).toEqual([
    {
      page_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      author_name: "Grace",
      content: "Can I use butter instead?",
    },
  ]);
});

test("the stars wait for functional consent, then a click sends the vote", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto(`${origin}${pagePath}`);
  const control = page.locator("[data-rating-vote]");
  // Parked by the consent provider: ratings declares the visitor-id purpose.
  const parked = page.locator('script[type="text/plain"][data-caelo-plugin="ratings"]');
  await expect(parked).toHaveAttribute("data-caelo-consent", "functional");
  await expect(control).toBeHidden();

  // What the consent provider does once the visitor allows functional cookies:
  // load the parked script, a file of the ratings plugin on this site.
  const parkedSrc = await parked.getAttribute("data-caelo-src");
  expect(parkedSrc).toMatch(/^\/_caelo\/plugin\/ratings\/[\w./-]+\.js$/);
  await page.addScriptTag({ url: new URL(parkedSrc as string, origin).toString() });
  await expect(control).toBeVisible();

  await page.route("**/api/plugin/ratings/submit", async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  const four = control.locator('button[data-rating-score="4"]');
  await four.click();
  await expect(page.getByText("Sending your rating…")).toBeVisible();
  await expect(four).toBeDisabled();
  await expect(page.getByText("Thank you for your rating.")).toBeVisible({ timeout: 30_000 });
  await expect(four).toHaveAttribute("aria-pressed", "true");
  await expect(four).toBeEnabled();

  const { votes } = await waiting(page);
  expect(votes.map((v) => v.score)).toEqual([4]);
});
