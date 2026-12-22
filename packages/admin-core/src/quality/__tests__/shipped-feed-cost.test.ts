// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (decision 5) — the measurement before activation, for every shipped
 * plugin in CI: each content-feed handler runs against the generated sites
 * of 50 and 5,000 pages (plugin-host cost-measure), and none may cost more
 * per page on the large site. The same measurement a runtime-installed
 * plugin gets when it is submitted (one plugin model, CLAUDE.md §2).
 *
 * #1845 — the release carries the result: each shipped plugin with a
 * content feed has `feed-cost.json` in its package, the measurement of
 * exactly this release (its version and declarations digest: the manifest
 * digest without its client files, whose text is the toolchain's). A release that
 * waits for the Owner's approval shows it on its card without running any
 * of its code in the admin. This test fails when the file is missing, stale
 * or differs from what the code measures now; write them again with
 *
 *   CAELO_WRITE_FEED_COST=1 bun test packages/admin-core/src/quality/__tests__/shipped-feed-cost.test.ts
 *
 * A failure names the handler, what grew per page and the next step.
 */

import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import authPlugin from "@caelo-cms/plugin-auth";
import commentsPlugin from "@caelo-cms/plugin-comments";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import formsPlugin from "@caelo-cms/plugin-forms";
import {
  measureShippedRelease,
  readShippedFeedCost,
  SHIPPED_FEED_COST_FILE,
  shippedFeedCost,
} from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import newsletterPlugin from "@caelo-cms/plugin-newsletter";
import ratingsPlugin from "@caelo-cms/plugin-ratings";
import seoPlugin from "@caelo-cms/plugin-seo";
import siteAssistantPlugin from "@caelo-cms/plugin-site-assistant";
import siteSearchPlugin from "@caelo-cms/plugin-site-search";

const PLUGINS_ROOT = join(import.meta.dir, "../../../../plugins");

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

const WRITE = process.env.CAELO_WRITE_FEED_COST === "1";

describe("#1843 — every shipped plugin's cost per page does not grow with the site", () => {
  for (const def of SHIPPED) {
    it(`${def.slug}: measured, and its release carries the measurement (#1845)`, async () => {
      const dir = join(PLUGINS_ROOT, def.slug);
      expect(existsSync(join(dir, "package.json"))).toBe(true);
      const path = join(dir, SHIPPED_FEED_COST_FILE);
      const record = await measureShippedRelease(def as never);
      if (record === null) {
        // Nothing to measure: the package carries no file either.
        expect(existsSync(path)).toBe(false);
        return;
      }
      expect(record.refusal).toBeNull();
      for (const h of record.handlers) expect(h.grew).toBeNull();
      const text = `${JSON.stringify(record, null, 2)}\n`;
      if (WRITE) writeFileSync(path, text);
      expect(
        existsSync(path),
        `${def.slug} carries no ${SHIPPED_FEED_COST_FILE}: write it with CAELO_WRITE_FEED_COST=1 (see this file's header)`,
      ).toBe(true);
      const shipped = shippedFeedCost.parse(JSON.parse(readFileSync(path, "utf8")));
      expect(
        shipped,
        `${def.slug}'s ${SHIPPED_FEED_COST_FILE} is not what this release measures: write it again with CAELO_WRITE_FEED_COST=1 (see this file's header)`,
      ).toEqual(record);
      // The loader reads it as the release's own measurement.
      const reading = readShippedFeedCost(dir, {
        slug: record.slug,
        version: record.version,
        declarationsDigest: record.declarationsDigest,
      });
      expect(reading.kind).toBe("measured");
    }, 120_000);
  }
});
