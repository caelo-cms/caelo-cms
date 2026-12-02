// SPDX-License-Identifier: MPL-2.0

/**
 * The layout measurement of an audited page (the core `layout` check,
 * checks/layout.ts): text cut off inside its box and a page wider than the
 * screen, measured with `measureClippedText` (@caelo-cms/shared) at two
 * widths.
 *
 * It runs in the audit browser, after the page's Lighthouse runs and in a
 * browser context of its own (lighthouse-session.ts): the parallel audit
 * task on Google Cloud, the in-process child on self-hosted installs. That
 * browser already loads every page the audit renders, and it is the only
 * browser an audit may start: the audit's own job passes IAP and runs none
 * (CLAUDE.md §11.B, Tier 5).
 *
 * Widths: Lighthouse's mobile device (the same emulation its runs use, so
 * a finding and a Lighthouse score describe one phone) and 1280px, the
 * laptop width `screenshot_page` captures by default.
 */

import { clippedTextMeasurementSchema, measureClippedText } from "@caelo-cms/shared";
import { z } from "zod";

/** One width the audit lays a page out at. */
export interface LayoutWidth {
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor: number;
  readonly isMobile: boolean;
}

/**
 * Lighthouse's mobile screen emulation (`screenEmulationMetrics.mobile`,
 * lighthouse/core/config/constants.js; a test pins it) and a 1280px laptop.
 */
export const LAYOUT_WIDTHS: readonly LayoutWidth[] = [
  { width: 412, height: 823, deviceScaleFactor: 1.75, isMobile: true },
  { width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false },
];

/** How long one width may take to load before the measurement fails. */
const LOAD_TIMEOUT_MS = 30_000;

/** A page's layout measurement, as the audit browser reports it. */
export const pageLayoutSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("measured"),
      widths: z
        .array(
          z
            .object({
              width: z.number().int().min(1).max(10_000),
              measurement: clippedTextMeasurementSchema,
            })
            .strict(),
        )
        .min(1)
        .max(4),
    })
    .strict(),
  /** The page could not be measured (did not load, the script failed). */
  z.object({ kind: z.literal("failed"), message: z.string().min(1).max(2000) }).strict(),
]);

export type PageLayout = z.infer<typeof pageLayoutSchema>;

/** The Playwright browser surface this file uses (Playwright is a dynamic import). */
export interface LayoutBrowser {
  newContext(options: Record<string, unknown>): Promise<{
    newPage(): Promise<{
      goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>;
      evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R>;
    }>;
    close(): Promise<void>;
  }>;
}

/**
 * Load `url` at every {@link LAYOUT_WIDTHS} width, each in a fresh browser
 * context (scripts run, as for a visitor), and measure it once its fonts
 * are in. Never throws: a page that cannot be measured is a `failed`
 * result, which the `layout` check reports as a check error.
 */
export async function measurePageLayout(browser: LayoutBrowser, url: string): Promise<PageLayout> {
  const widths: { width: number; measurement: z.infer<typeof clippedTextMeasurementSchema> }[] = [];
  try {
    for (const w of LAYOUT_WIDTHS) {
      const context = await browser.newContext({
        viewport: { width: w.width, height: w.height },
        deviceScaleFactor: w.deviceScaleFactor,
        isMobile: w.isMobile,
        hasTouch: w.isMobile,
      });
      try {
        const page = await context.newPage();
        const response = await page.goto(url, { waitUntil: "load", timeout: LOAD_TIMEOUT_MS });
        const status = response?.status() ?? 0;
        if (status >= 400) {
          return { kind: "failed", message: `${url} answered HTTP ${status} at ${w.width}px` };
        }
        // Text is measured in the fonts it shows in: a web font that is
        // wider than its fallback can turn a fitting line into a cut one.
        await page.evaluate(() => document.fonts.ready.then(() => true));
        const raw = await page.evaluate(measureClippedText, {});
        const parsed = clippedTextMeasurementSchema.safeParse(raw);
        if (!parsed.success) {
          return {
            kind: "failed",
            message: `the measurement at ${w.width}px returned an invalid result: ${parsed.error.message.slice(0, 300)}`,
          };
        }
        widths.push({ width: w.width, measurement: parsed.data });
      } finally {
        await context.close();
      }
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { kind: "failed", message: `could not measure ${url}: ${message}`.slice(0, 2000) };
  }
  return { kind: "measured", widths };
}
