// SPDX-License-Identifier: MPL-2.0

/**
 * #1950 (PR #1951 reviews): a root component whose mount effect throws must
 * not break the page.
 * - The gate must lift. An error in a mount effect aborts Svelte's effect
 *   flush, so a root `onMount` after it never ran and `untilHydrated()`
 *   stayed true for every control; `markHydratedAfterHydration()` queues a
 *   microtask instead, which runs once the synchronous hydration is done.
 * - The page's own mount effects must run. The aborted flush also skipped
 *   them, so a `use:confirmSubmit` form posted without asking. The root
 *   layout puts its components in `<svelte:boundary onerror>`, which keeps
 *   their errors from aborting the flush.
 *
 * The fixture (`fixtures/hydration-mark/`) mirrors the root layout and is
 * compiled here with the real `lib/hydration.svelte.ts` and
 * `lib/confirm.svelte.ts`, rendered on the server, then hydrated in the
 * browser. `hydration-gate.test.ts` checks that the root layout keeps the
 * boundaries.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { build, type Plugin, transform } from "esbuild";
import { compile, compileModule } from "svelte/compiler";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "hydration-mark");

/** Compiles `.svelte` components and `.svelte.ts` modules for one side. */
function sveltePlugin(generate: "client" | "server"): Plugin {
  return {
    name: "svelte",
    setup(b) {
      b.onLoad({ filter: /\.svelte$/ }, (args) => ({
        contents: compile(readFileSync(args.path, "utf8"), { generate, filename: args.path }).js
          .code,
        loader: "js",
      }));
      b.onLoad({ filter: /\.svelte\.ts$/ }, async (args) => {
        const js = await transform(readFileSync(args.path, "utf8"), { loader: "ts" });
        return {
          contents: compileModule(js.code, { generate, filename: args.path }).js.code,
          loader: "js",
        };
      });
    },
  };
}

async function bundle(generate: "client" | "server", entry: string): Promise<string> {
  const out = await build({
    stdin: { contents: entry, resolveDir: FIXTURE, loader: "js" },
    bundle: true,
    write: false,
    format: generate === "server" ? "esm" : "iife",
    platform: generate === "server" ? "node" : "browser",
    conditions: generate === "server" ? [] : ["browser"],
    plugins: [sveltePlugin(generate)],
    logLevel: "error",
  });
  return out.outputFiles[0]?.text ?? "";
}

/** Server-renders the fixture root. */
async function serverRender(): Promise<string> {
  const code = await bundle(
    "server",
    `export { render } from "svelte/server"; export { default } from "./Root.svelte";`,
  );
  const dir = mkdtempSync(join(tmpdir(), "hydration-mark-"));
  try {
    const file = join(dir, "server.mjs");
    writeFileSync(file, code);
    const mod = (await import(pathToFileURL(file).href)) as {
      render: (c: unknown) => { body: string };
      default: unknown;
    };
    return mod.render(mod.default).body;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a root component whose mount throws neither keeps the admin disabled nor skips the page's effects", async ({
  page,
}) => {
  const body = await serverRender();
  const client = await bundle(
    "client",
    `import { hydrate } from "svelte"; import Root from "./Root.svelte";
     window.__hydrate = () => hydrate(Root, { target: document.getElementById("app") });`,
  );
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  await page.setContent(`<!doctype html><html><body><div id="app">${body}</div></body></html>`);
  const button = page.getByRole("button", { name: "Go" });
  // As rendered on the server: waiting.
  await expect(button).toBeDisabled();

  await page.addScriptTag({ content: client });
  await page.evaluate(() => (window as unknown as { __hydrate: () => void }).__hydrate());

  await expect(page.locator("html")).toHaveAttribute("data-hydrated", "");
  await expect(button).toBeEnabled();
  await button.click();
  await expect(page.getByTestId("clicked")).toHaveText("true");

  // The form asks before it posts: its action was attached.
  await page.getByRole("button", { name: "Discard" }).click();
  await expect(page.getByTestId("asked")).toHaveText("Discard only?");

  // The throw did happen, during the same hydration, and the boundary caught it.
  expect(errors.some((e) => e.includes("[root layout] a component failed to mount"))).toBe(true);
});
