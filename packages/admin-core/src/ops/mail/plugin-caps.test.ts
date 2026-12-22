// SPDX-License-Identifier: MPL-2.0

/**
 * #1735 — the rule that picks the daily mail cap a plugin is held to, and
 * what the plugin is told when it reached it.
 */

import { describe, expect, it } from "bun:test";
import { mailRefusalMessage } from "../../email/declared-send.js";
import { bindingMailCap } from "./plugin-caps.js";

describe("bindingMailCap: the lower of the granted and the Owner's cap", () => {
  it("is the granted cap when the Owner set none", () => {
    expect(bindingMailCap({ granted: 500, owner: null })).toEqual({ cap: 500, source: "granted" });
  });

  it("is the Owner's cap when it is lower", () => {
    expect(bindingMailCap({ granted: 500, owner: 20 })).toEqual({ cap: 20, source: "owner" });
  });

  it("stays the lower of the two after the grant changes", () => {
    // A later version approved with a lower cap: the grant binds again.
    expect(bindingMailCap({ granted: 10, owner: 20 })).toEqual({ cap: 10, source: "granted" });
    // A later version approved with a higher cap never lifts the Owner's.
    expect(bindingMailCap({ granted: 5000, owner: 20 })).toEqual({ cap: 20, source: "owner" });
  });

  it("names the granted cap on a tie: raising the Owner's would not help", () => {
    expect(bindingMailCap({ granted: 20, owner: 20 })).toEqual({ cap: 20, source: "granted" });
  });

  it("is none without a granted cap, whatever the Owner set: an Owner's cap never grants", () => {
    expect(bindingMailCap({ granted: null, owner: null })).toBeNull();
    expect(bindingMailCap({ granted: null, owner: 20 })).toBeNull();
  });
});

describe("mailRefusalMessage: which cap, the count and the next step", () => {
  it("names the approved cap and the new-version step", () => {
    const m = mailRefusalMessage({
      refused: "plugin-cap",
      cap: 2,
      capSource: "granted",
      count: 2,
    });
    expect(m).toContain("the daily mail cap approved with it (2 in any 24 hours)");
    expect(m).toContain("2 of its mails went out in the last 24 hours");
    expect(m).toContain("a higher cap needs a new version");
    expect(m).not.toContain("Settings → Plugins");
  });

  it("names the Owner's cap, the approved one above it and where the Owner changes it", () => {
    const m = mailRefusalMessage({
      refused: "plugin-cap",
      cap: 3,
      capSource: "owner",
      grantedCap: 500,
      count: 7,
    });
    expect(m).toContain("the daily mail cap the Owner set for it (3 in any 24 hours");
    expect(m).toContain("below the 500 approved with it");
    // The Owner lowered the cap after more mails had gone out.
    expect(m).toContain("7 of its mails went out in the last 24 hours");
    expect(m).toContain("the Owner raises or clears this cap at Settings → Plugins");
    expect(m).not.toContain("new version");
  });

  it("keeps the other refusals' next steps", () => {
    expect(mailRefusalMessage({ refused: "plugin-no-cap" })).toContain(
      "declare capabilityConstraints.email.maxDailySends",
    );
    expect(mailRefusalMessage({ refused: "site-cap" })).toContain("Settings → Email");
    expect(mailRefusalMessage({ refused: "recipient-cap" })).toContain("after 24 hours");
  });
});
