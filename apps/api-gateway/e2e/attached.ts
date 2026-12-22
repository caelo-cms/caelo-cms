// SPDX-License-Identifier: MPL-2.0

/**
 * The check a gateway fixture runs after `bootstrapDispatchOnly`: the
 * plugins it serves are attached.
 *
 * Other plugins may be attached as well. The gateway attaches every plugin
 * the published registry holds, as on any install with more than one
 * active plugin, and the browser suite shares one database: a plugin a
 * spec of the `main` project activated is in the registry a visitor site
 * releases after it. Requiring the fixture's plugins to be the only ones
 * failed the site search's setup whenever such a plugin was still active
 * (plugin-panel-test-data.browser.ts left its plugin active when its
 * cleanup's request was cut off). The others are named on stderr, so a
 * plugin a spec forgot to disable stays visible in the log.
 */

/** What this check reads of a `bootstrapDispatchOnly` report. */
interface AttachReport {
  readonly loaded: ReadonlyArray<{ readonly slug: string }>;
}

/**
 * Throws unless every plugin in `slugs` is attached; names the other
 * attached plugins on stderr.
 *
 * @example
 *   requireAttached(await bootstrapDispatchOnly({ ... }), ["site-search"]);
 */
export function requireAttached(report: AttachReport, slugs: readonly string[]): void {
  const loaded = new Set(report.loaded.map((p) => p.slug));
  const missing = slugs.filter((slug) => !loaded.has(slug));
  if (missing.length > 0) {
    throw new Error(`the gateway did not attach ${missing.join(" + ")}: ${JSON.stringify(report)}`);
  }
  const others = [...loaded].filter((slug) => !slugs.includes(slug));
  if (others.length > 0) {
    console.error(
      `[fixture] the gateway also attached ${others.join(", ")}: active in this database`,
    );
  }
}
