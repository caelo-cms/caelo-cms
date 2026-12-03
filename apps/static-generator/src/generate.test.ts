// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { robotsRulesSchema } from "@caelo-cms/shared";
import {
  assertNoPluginMarkers,
  buildRobotsTxt,
  envNoindexBuildError,
  manifestBakesEnvNoindex,
  missingRootPageError,
  pageOutputPath,
  zeroPageBuildError,
} from "./generate.js";
import { buildRobotsTxtWithSitemap } from "./seo-pass.js";

describe("pageOutputPath", () => {
  // #390 — input is the COMPOSED path (pages.current_path): home
  // designation, prefixes, and slug formats are already baked in by
  // the write ops; this function only maps path → emitted file.
  it("emits index.html for the composed root", () => {
    expect(pageOutputPath("/")).toBe("index.html");
    expect(pageOutputPath("")).toBe("index.html");
  });

  it("emits clean-URL nested paths for non-root paths", () => {
    expect(pageOutputPath("/about")).toBe("about/index.html");
    expect(pageOutputPath("/about/")).toBe("about/index.html");
    expect(pageOutputPath("/blog/first-post")).toBe("blog/first-post/index.html");
    // A prefixed path (URL-plugin contribution) nests the same way.
    expect(pageOutputPath("/de/pricing")).toBe("de/pricing/index.html");
  });

  describe("no-extension mode (v0.2.85)", () => {
    it("emits the bare path (no extension) for non-root pages", () => {
      expect(pageOutputPath("/about", "no-extension")).toBe("about");
      expect(pageOutputPath("/blog/post-1", "no-extension")).toBe("blog/post-1");
      expect(pageOutputPath("/de/pricing", "no-extension")).toBe("de/pricing");
    });

    it("keeps index.html for the root regardless of style", () => {
      // Root must serve from the bucket root + browsers expect
      // /index.html; the page emits <link rel='canonical' href='/'>
      // so search engines consolidate.
      expect(pageOutputPath("/", "no-extension")).toBe("index.html");
    });

    it("default 'directory' style preserves pre-v0.2.85 behavior", () => {
      expect(pageOutputPath("/about")).toBe("about/index.html");
      expect(pageOutputPath("/about", "directory")).toBe("about/index.html");
    });

    it("rejects dot and dot-dot path traversal segments", () => {
      expect(() => pageOutputPath("/../escape")).toThrow(/invalid page path/);
      expect(() => pageOutputPath("/a/./b")).toThrow(/invalid page path/);
      expect(() => pageOutputPath("/a//b")).toThrow(/invalid page path/);
    });
  });
});

describe("buildRobotsTxt", () => {
  it("blocks all crawlers when noindex (staging requirement)", () => {
    expect(buildRobotsTxt("noindex")).toContain("Disallow: /");
  });

  it("allows crawlers when index (production default)", () => {
    expect(buildRobotsTxt("index")).toContain("Allow: /");
  });
});

describe("buildRobotsTxtWithSitemap (promote rewrites robots.txt with it)", () => {
  it("staging never references the sitemap or the feed, even when the build ships them", () => {
    expect(
      buildRobotsTxtWithSitemap(
        "noindex",
        "https://example.com",
        { sitemap: true, feed: true },
        [],
      ),
    ).toBe("User-agent: *\nDisallow: /\n");
  });

  it("production points crawlers at the sitemap", () => {
    expect(
      buildRobotsTxtWithSitemap(
        "index",
        "https://example.com/",
        { sitemap: true, feed: false },
        [],
      ),
    ).toBe("User-agent: *\nAllow: /\n\nSitemap: https://example.com/sitemap.xml\n");
    expect(
      buildRobotsTxtWithSitemap(
        "index",
        "https://example.com",
        { sitemap: false, feed: false },
        [],
      ),
    ).toBe("User-agent: *\nAllow: /\n");
  });

  it("production lists the feed as a second sitemap (search engines take Atom as one)", () => {
    expect(
      buildRobotsTxtWithSitemap("index", "https://example.com/", { sitemap: true, feed: true }, []),
    ).toBe(
      "User-agent: *\nAllow: /\n\nSitemap: https://example.com/sitemap.xml\nSitemap: https://example.com/feed.xml\n",
    );
    expect(
      buildRobotsTxtWithSitemap("index", "https://example.com", { sitemap: false, feed: true }, []),
    ).toBe("User-agent: *\nAllow: /\n\nSitemap: https://example.com/feed.xml\n");
  });
});

describe("#1706 — the Owner's robots.txt rules", () => {
  const rules = robotsRulesSchema.parse([
    { userAgents: ["*"], disallow: ["/de/suche/", "/en/search/"] },
    { userAgents: ["GPTBot", "CCBot"], disallow: ["/"] },
  ]);

  it("production carries them: the * group as the Owner wrote it, then each named crawler", () => {
    expect(
      buildRobotsTxtWithSitemap(
        "index",
        "https://example.com",
        { sitemap: true, feed: false },
        rules,
      ),
    ).toBe(
      [
        "User-agent: *",
        "Disallow: /de/suche/",
        "Disallow: /en/search/",
        "",
        "User-agent: GPTBot",
        "User-agent: CCBot",
        "Disallow: /",
        "",
        "Sitemap: https://example.com/sitemap.xml",
        "",
      ].join("\n"),
    );
  });

  it("staging keeps every crawler out whatever the rules say", () => {
    expect(
      buildRobotsTxtWithSitemap(
        "noindex",
        "https://example.com",
        { sitemap: true, feed: true },
        rules,
      ),
    ).toBe("User-agent: *\nDisallow: /\n");
  });

  it("keeps `Allow: /` only where the Owner has no * group, so it never undoes their Disallow", () => {
    const named = robotsRulesSchema.parse([{ userAgents: ["GPTBot"], disallow: ["/"] }]);
    expect(
      buildRobotsTxtWithSitemap(
        "index",
        "https://example.com",
        { sitemap: false, feed: false },
        named,
      ),
    ).toBe("User-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /\n");
    const everyone = robotsRulesSchema.parse([{ userAgents: ["*"], disallow: ["/"] }]);
    expect(
      buildRobotsTxtWithSitemap(
        "index",
        "https://example.com",
        { sitemap: false, feed: false },
        everyone,
      ),
    ).toBe("User-agent: *\nDisallow: /\n");
  });

  it("percent-encodes paths outside ASCII and keeps the wildcards", () => {
    const umlaut = robotsRulesSchema.parse([
      { userAgents: ["*"], disallow: ["/de/über-uns/*?q=$"] },
    ]);
    expect(
      buildRobotsTxtWithSitemap(
        "index",
        "https://example.com",
        { sitemap: false, feed: false },
        umlaut,
      ),
    ).toBe("User-agent: *\nDisallow: /de/%C3%BCber-uns/*?q=$\n");
  });
});

describe("manifestBakesEnvNoindex (promote guard)", () => {
  it("trusts only an explicit envNoindexInHtml: false", () => {
    expect(manifestBakesEnvNoindex({ envNoindexInHtml: false })).toBe(false);
    // Legacy manifests (pre env-independent SEO pass) omit the flag.
    expect(manifestBakesEnvNoindex({ env: "staging" })).toBe(true);
    expect(manifestBakesEnvNoindex(null)).toBe(true);
    expect(manifestBakesEnvNoindex("{}")).toBe(true);
  });

  it("the refusal names the next step", () => {
    expect(envNoindexBuildError("run-1").message).toContain("run Stage again");
  });
});

// Migration run #9 R10 (issue #262) — a full staging/production build
// with zero published pages must fail loudly instead of shipping an
// empty site behind a success toast.
describe("zeroPageBuildError", () => {
  it("fails a full staging build with 0 published pages, pointing at bulk publish", () => {
    const msg = zeroPageBuildError({ pageCount: 0, env: "staging", incremental: false });
    expect(msg).not.toBeNull();
    expect(msg).toContain("0 published pages");
    expect(msg).toContain("set_pages_status_many");
  });

  it("fails a full production build with 0 published pages", () => {
    expect(zeroPageBuildError({ pageCount: 0, env: "production", incremental: false })).toContain(
      "0 published pages",
    );
  });

  it("allows 0 pages on the dev target (unfiltered debugging surface)", () => {
    expect(zeroPageBuildError({ pageCount: 0, env: "dev", incremental: false })).toBeNull();
  });

  it("allows an incremental build matching 0 published pages (a rebuild of draft pages)", () => {
    expect(zeroPageBuildError({ pageCount: 0, env: "staging", incremental: true })).toBeNull();
  });

  it("allows any build with at least one page", () => {
    expect(zeroPageBuildError({ pageCount: 1, env: "staging", incremental: false })).toBeNull();
    expect(zeroPageBuildError({ pageCount: 92, env: "production", incremental: false })).toBeNull();
  });
});

// issue #302 (run #14 finding) — a build where no page lands at the bucket
// root ships a site whose `/` 404s. The migration flow built the homepage
// under a source-derived slug and nothing failed; this guard makes it loud.
describe("missingRootPageError", () => {
  it("REGRESSION run #14: fails a staging build whose homepage has a source-derived slug", () => {
    const msg = missingRootPageError({
      outputPaths: ["startseite/index.html", "pricing/index.html", "blog/a/index.html"],
      rootEligibleSlugs: ["startseite", "pricing", "blog/a"],
      env: "staging",
      incremental: false,
    });
    expect(msg).not.toBeNull();
    expect(msg).toContain("no page serves the site root");
    // The message carries the next step for the AI (CLAUDE.md §11).
    expect(msg).toContain("set_home_page");
    expect(msg).not.toContain("update_pages_many");
    expect(msg).toContain("'home'");
  });

  it("passes when the homepage slug is 'home' (emitted at index.html)", () => {
    expect(
      missingRootPageError({
        outputPaths: ["index.html", "pricing/index.html"],
        rootEligibleSlugs: ["home", "pricing"],
        env: "production",
        incremental: false,
      }),
    ).toBeNull();
  });

  it("skips dev builds and incremental builds", () => {
    const args = {
      outputPaths: ["about/index.html"],
      rootEligibleSlugs: ["about"],
    } as const;
    expect(missingRootPageError({ ...args, env: "dev", incremental: false })).toBeNull();
    expect(missingRootPageError({ ...args, env: "staging", incremental: true })).toBeNull();
  });

  it("skips when no page could claim the root (all locales prefixed)", () => {
    expect(
      missingRootPageError({
        outputPaths: ["de/index.html", "fr/index.html"],
        rootEligibleSlugs: [],
        env: "production",
        incremental: false,
      }),
    ).toBeNull();
  });

  it("caps the slug sample at 10 entries", () => {
    const slugs = Array.from({ length: 15 }, (_, i) => `page-${i}`);
    const msg = missingRootPageError({
      outputPaths: slugs.map((s) => `${s}/index.html`),
      rootEligibleSlugs: slugs,
      env: "staging",
      incremental: false,
    });
    expect(msg).toContain("page-9");
    expect(msg).not.toContain("page-10");
    expect(msg).toContain(", …");
  });
});

describe("assertNoPluginMarkers (#605)", () => {
  const lists = ["language_links", "consent_categories"];

  it("passes pages whose plugin lists were resolved", () => {
    expect(() =>
      assertNoPluginMarkers(
        [{ pageSlug: "home", html: "<ul><li>Deutsch</li></ul>{{#own_field}}x{{/own_field}}" }],
        lists,
      ),
    ).not.toThrow();
  });

  it("names every page and list that would ship raw markers", () => {
    expect(() =>
      assertNoPluginMarkers(
        [
          {
            pageSlug: "home",
            html: "{{#consent_categories}}<label>{{label}}</label>{{/consent_categories}}",
          },
          { pageSlug: "about", html: "{{ ^language_links }}none{{/language_links}}" },
        ],
        lists,
      ),
    ).toThrow(/2 page\(s\).*"home": consent_categories.*"about": language_links/);
  });

  it("a window of a plugin list that survived is that list's marker (#1893)", () => {
    expect(() =>
      assertNoPluginMarkers(
        [{ pageSlug: "home", html: "{{#language_links.after_3}}more{{/language_links.after_3}}" }],
        lists,
      ),
    ).toThrow(/"home": language_links/);
  });
});
