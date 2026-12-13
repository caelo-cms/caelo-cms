// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { describeExpectedEnd, describeFeedWait, expectedPassEnd } from "./feed-wait.js";

const START = "2026-12-13T10:00:00.000Z";
const at = (iso: string) => Date.parse(iso);

describe("expectedPassEnd (#1998)", () => {
  it("projects the pace kept so far, the time between ticks included", () => {
    // A third done in ten minutes: twenty minutes left.
    expect(
      expectedPassEnd({ done: 100, total: 300, startedAt: START }, at("2026-12-13T10:10:00Z")),
    ).toBe("2026-12-13T10:30:00.000Z");
  });

  it("says nothing before the first items, or without a start", () => {
    expect(expectedPassEnd({ done: 0, total: 300, startedAt: START }, at(START) + 60_000)).toBe(
      null,
    );
    expect(expectedPassEnd({ done: 10, total: 300, startedAt: null }, at(START))).toBe(null);
    expect(expectedPassEnd({ done: 10, total: 300, startedAt: START }, at(START))).toBe(null);
  });

  it("ends now once the done count reaches the (upper-bound) total", () => {
    const now = at("2026-12-13T10:05:00Z");
    expect(expectedPassEnd({ done: 320, total: 300, startedAt: new Date(START) }, now)).toBe(
      new Date(now).toISOString(),
    );
  });
});

describe("describeExpectedEnd (#1998)", () => {
  const now = at("2026-12-13T10:00:00Z");
  it("names minutes, then hours, with the UTC time", () => {
    expect(describeExpectedEnd("2026-12-13T10:25:00Z", now)).toBe(
      ", expected to end in about 25 min (by 2026-12-13 10:25 UTC)",
    );
    expect(describeExpectedEnd("2026-12-13T13:00:00Z", now)).toBe(
      ", expected to end in about 3 h (by 2026-12-13 13:00 UTC)",
    );
    expect(describeExpectedEnd("2026-12-13T10:00:30Z", now)).toBe(
      ", expected to end within a minute (by 2026-12-13 10:00 UTC)",
    );
  });

  it("is empty without an estimate", () => {
    expect(describeExpectedEnd(null, now)).toBe("");
    expect(describeExpectedEnd(undefined, now)).toBe("");
    expect(describeExpectedEnd("not a time", now)).toBe("");
  });
});

describe("describeFeedWait with the expected end (#1998)", () => {
  it("tells the AI and the editor how far a draft pass is and when it ends", () => {
    expect(
      describeFeedWait(
        [
          {
            slug: "consent-manager",
            reason: "new",
            done: 120_000,
            total: 1_900_000,
            feed: "draft",
            expectedEndAt: "2026-12-13T10:40:00Z",
          },
        ],
        at("2026-12-13T10:00:00Z"),
      ),
    ).toBe(
      "consent-manager is re-reading every draft item after its activation, 120000 of 1900000 done, expected to end in about 40 min (by 2026-12-13 10:40 UTC)",
    );
  });

  it("reads as before without an estimate", () => {
    expect(
      describeFeedWait([
        { slug: "seo", reason: "settings", done: 120, total: 331 },
        { slug: "international-site", reason: null, done: 0, total: 0, feed: "draft" },
      ]),
    ).toBe(
      "seo is re-checking 331 pages for its new settings, 120 done; international-site is taking in the changes made before the Stage",
    );
  });
});
