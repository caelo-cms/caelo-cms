// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { updateKind } from "./platform-updates.js";
import {
  compareVersions,
  isNewerVersion,
  isStableVersion,
  parseVersion,
  SEMVER_PATTERN,
} from "./version.js";

// A release candidate is what the release gate and the scratch installs
// run (`0.12.38-rc.1`): splitting it on "." gave a patch of NaN, so the
// next patch read "0.12.NaN" and the update checks compared nothing.
const RC = "0.12.38-rc.1";

describe("parseVersion", () => {
  it("parses a release candidate's numbers and its pre-release tag", () => {
    expect(parseVersion(RC)).toEqual({
      major: 0,
      minor: 12,
      patch: 38,
      preRelease: "rc.1",
      raw: RC,
    });
    expect(parseVersion("0.12.38").preRelease).toBeNull();
  });

  it("refuses what SemVer refuses", () => {
    for (const bad of [
      "v0.12.38",
      "0.12",
      "0.12.38-",
      "0.12.38-rc..1",
      "0.12.38-rc 1",
      "",
      // SemVer §2 and §9: numeric identifiers carry no leading zero.
      "01.12.38",
      "0.012.38",
      "0.12.038",
      "0.12.38-rc.01",
      "0.12.38+build.1",
    ]) {
      expect(() => parseVersion(bad)).toThrow(`invalid Caelo version: ${bad}`);
      expect(SEMVER_PATTERN.test(bad)).toBe(false);
    }
  });
});

describe("isStableVersion", () => {
  it("takes a release without a pre-release, by the one pattern", () => {
    expect(isStableVersion("0.12.38")).toBe(true);
    for (const not of [RC, "v0.12.38", "0.12.038", "0.12", "0.12.38+b"]) {
      expect(isStableVersion(not)).toBe(false);
    }
  });
});

describe("compareVersions (SemVer 2.0.0 precedence)", () => {
  it("orders numbers numerically and a pre-release before its release", () => {
    const ordered = [
      "0.9.9",
      "0.12.9",
      "0.12.38-alpha.1",
      "0.12.38-beta",
      "0.12.38-rc.1",
      "0.12.38-rc.2",
      "0.12.38-rc.10",
      "0.12.38",
      "0.12.39",
      "1.0.0",
    ];
    const shuffled = [...ordered].reverse();
    expect(shuffled.sort(compareVersions)).toEqual(ordered);
    expect(compareVersions(RC, RC)).toBe(0);
  });

  it("compares numeric identifiers beyond 2^53 exactly", () => {
    expect(compareVersions("0.12.38-rc.9007199254740993", "0.12.38-rc.9007199254740992")).toBe(1);
    expect(compareVersions("9007199254740993.0.0", "9007199254740992.0.0")).toBe(1);
    // An identifier with letters is text, and text sorts after any number.
    expect(compareVersions("0.12.38-rc.0a", "0.12.38-rc.99")).toBe(1);
    expect(compareVersions("0.12.38-rc.0", "0.12.38-rc.0")).toBe(0);
  });

  it("throws on a string that is not a version", () => {
    expect(() => compareVersions("latest", RC)).toThrow("invalid Caelo version: latest");
  });
});

describe("isNewerVersion with release candidates", () => {
  it("orders rc.10 after rc.9, not as text", () => {
    expect(isNewerVersion("0.12.38-rc.10", "0.12.38-rc.9")).toBe(true);
    expect(isNewerVersion("0.12.38-rc.9", "0.12.38-rc.10")).toBe(false);
  });

  it("sees the next patch and the stable release as newer than an install on an RC", () => {
    const { major, minor, patch } = parseVersion(RC);
    expect(isNewerVersion(`${major}.${minor}.${patch + 1}`, RC)).toBe(true);
    expect(isNewerVersion("0.12.38", RC)).toBe(true);
    expect(isNewerVersion("0.12.37", RC)).toBe(false);
  });
});

describe("updateKind from an install on an RC", () => {
  it("classifies the step by the same parser", () => {
    expect(updateKind(RC, "0.12.39")).toBe("patch");
    expect(updateKind(RC, "0.12.38")).toBe("patch");
    expect(updateKind(RC, "0.12.38-rc.10")).toBe("patch");
    expect(updateKind(RC, "0.13.0")).toBe("minor");
    expect(updateKind(RC, "0.12.37")).toBeNull();
  });
});
