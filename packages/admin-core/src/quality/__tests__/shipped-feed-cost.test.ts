// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (decision 5) — the measurement before activation, for every shipped
 * plugin in CI: each content-feed handler runs against the generated sites
 * of 50 and 5,000 pages (plugin-host cost-measure), and none may cost more
 * per page on the large site. The same measurement a runtime-installed
 * plugin gets before it may be activated (one plugin model, CLAUDE.md §2).
 *
 * A failure names the handler, what grew per page and the next step.
 */

import { describe, expect, it } from "bun:test";
import authPlugin from "@caelo-cms/plugin-auth";
import commentsPlugin from "@caelo-cms/plugin-comments";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import formsPlugin from "@caelo-cms/plugin-forms";
import { measureFeedCost, type OperationRunner } from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import newsletterPlugin from "@caelo-cms/plugin-newsletter";
import ratingsPlugin from "@caelo-cms/plugin-ratings";
import { manifestFromDefinition } from "@caelo-cms/plugin-sdk";
import seoPlugin from "@caelo-cms/plugin-seo";
import siteAssistantPlugin from "@caelo-cms/plugin-site-assistant";
import siteSearchPlugin from "@caelo-cms/plugin-site-search";

const SHIPPED = [
  intlPlugin,
  consentPlugin,
  authPlugin,
  commentsPlugin,
  formsPlugin,
  newsletterPlugin,
  ratingsPlugin,
  seoPlugin,
  siteSearchPlugin,
  siteAssistantPlugin,
];

describe("#1843 — every shipped plugin's cost per page does not grow with the site", () => {
  for (const def of SHIPPED) {
    it(`${def.slug}`, async () => {
      const run: OperationRunner = async (op, ctx, args) =>
        (def.operations[op] as (c: unknown, a: unknown) => Promise<unknown>)(ctx, args);
      const m = await measureFeedCost(manifestFromDefinition(def), run);
      expect(m.refusal).toBeNull();
      for (const h of m.handlers) expect(h.grew).toBeNull();
    }, 120_000);
  }
});
