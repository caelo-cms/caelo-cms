// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  bodyContentDigests,
  pageContentFingerprint,
  pageContentFingerprintV1,
  visibleContent,
  visibleContents,
} from "./content-fingerprint.js";

describe("visibleContent", () => {
  it("keeps text, link targets, image sources and alternative texts", () => {
    expect(
      visibleContent(
        '<section class="hero"><h1>Hello &amp; welcome</h1><a href="/about" class="btn">About</a><img src="/_caelo/media/x" alt="A cat"></section>',
      ),
    ).toBe("Hello & welcome \u0001href=/about About \u0001src=/_caelo/media/x \u0001alt=A cat");
  });

  it("ignores markup, classes, styles, scripts and whitespace runs", () => {
    const a = '<div class="a"><p>One   two</p><script>track()</script><style>p{}</style></div>';
    const b = '<section data-x="1" style="color:red">\n  <p class="b">One two</p>\n</section>';
    expect(visibleContent(a)).toBe(visibleContent(b));
  });

  it("reads navigation in one reading and leaves it out of the other (#1900)", () => {
    const v = visibleContents(
      '<nav><a href="/">Start</a><nav><a href="/x">X</a></nav></nav><p>Body</p><nav>Menu</nav>',
    );
    // Elements add no space between their texts (as version 1 read them).
    expect(v.all).toBe("\u0001href=/ Start \u0001href=/x XBodyMenu");
    expect(v.withoutNavigation).toBe("Body");
  });
});

const TRAIL = (home: string) =>
  `<nav aria-label="Breadcrumb"><ol><li><a href="/">${home}</a></li><li>Pricing</li></ol></nav>`;
const BODY = `${TRAIL("Start")}<main><h1>Pricing</h1><p>From 10 EUR</p></main>`;

describe("pageContentFingerprint (version 2)", () => {
  const shown = {
    headTitle: "Pricing · Acme",
    metaDescription: "Plans.",
    bodyDigests: bodyContentDigests(BODY),
  };
  const base = pageContentFingerprint(shown);

  it("is a sha256 hex digest", () => {
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });

  it("moves with the <title>, the description and the body text", () => {
    expect(pageContentFingerprint({ ...shown, headTitle: "Prices · Acme" })).not.toBe(base);
    expect(pageContentFingerprint({ ...shown, metaDescription: "Our plans." })).not.toBe(base);
    const other = bodyContentDigests(
      `${TRAIL("Start")}<main><h1>Pricing</h1><p>From 12 EUR</p></main>`,
    );
    expect(pageContentFingerprint({ ...shown, bodyDigests: other })).not.toBe(base);
  });

  it("stays when only navigation changes: a renamed breadcrumb label dates no page", () => {
    const renamed = bodyContentDigests(
      `${TRAIL("Startseite")}<main><h1>Pricing</h1><p>From 10 EUR</p></main>`,
    );
    expect(pageContentFingerprint({ ...shown, bodyDigests: renamed })).toBe(base);
  });

  it("stays when only the markup around the same content changes", () => {
    const restyled = bodyContentDigests(
      '<nav class="crumbs"><a href="/">Start</a> / Pricing</nav><main class="new"><h1 class="t">Pricing</h1><p class="lead">From 10 EUR</p></main>',
    );
    expect(restyled.current).toBe(shown.bodyDigests.current);
  });
});

describe("pageContentFingerprintV1", () => {
  const digests = bodyContentDigests(BODY);

  it("is byte for byte what version 1 recorded (pinned to the old code's output)", () => {
    expect(digests.v1).toBe("f0e9f7a7f0d94a8a3ec038bf06c98955c9cf4e4224d6aec69c199a51457bb062");
    expect(
      pageContentFingerprintV1({
        title: "Pricing",
        headTitle: "Pricing",
        metaDescription: "Plans.",
        bodyDigests: digests,
      }),
    ).toBe("0cdd5799496c5b523b37f3f9090286463d7f557b28d969904eb233049941e605");
    expect(
      pageContentFingerprintV1({
        title: "Pricing",
        headTitle: "Pricing · Acme",
        metaDescription: "Plans.",
        bodyDigests: digests,
      }),
    ).toBe("8058996c543d662f84ff7b87eda1e46b155a26d2e94da4b53ae55ad0f778414f");
  });

  it("reads the body as version 1 saw it when that differs (a date it showed)", () => {
    const withToken = bodyContentDigests("<p>caelo-token</p>", "<p>2. Dezember 2026</p>");
    expect(withToken.v1).toBe(bodyContentDigests("<p>2. Dezember 2026</p>").v1);
    expect(withToken.current).toBe(bodyContentDigests("<p>caelo-token</p>").current);
  });
});
