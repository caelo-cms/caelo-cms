// SPDX-License-Identifier: MPL-2.0

/**
 * The staging host's old route (staging-old-route.ts): the value the
 * converge writes and the MCP-Auth-Proxy reads must round-trip, and a value
 * the converge would never write is refused instead of redirecting
 * somewhere guessed.
 */

import { describe, expect, it } from "bun:test";
import {
  formatStagingOldRoute,
  parseStagingOldRoute,
  STAGING_OLD_ROUTE_ENV,
} from "./staging-old-route.js";

const ROUTE = { host: "staging.acme.com", origin: "https://caelo-production-stg-1a2b3c.web.app" };

describe("the staging host's old route", () => {
  it("round-trips the converge's value", () => {
    expect(formatStagingOldRoute(ROUTE)).toBe(
      "staging.acme.com https://caelo-production-stg-1a2b3c.web.app",
    );
    expect(parseStagingOldRoute(formatStagingOldRoute(ROUTE))).toEqual(ROUTE);
    expect(
      parseStagingOldRoute(" Staging.ACME.com https://Caelo-Production-stg-1a2b3c.web.app "),
    ).toEqual(ROUTE);
  });

  it("is off when unset or empty", () => {
    expect(parseStagingOldRoute(undefined)).toBeNull();
    expect(parseStagingOldRoute("  ")).toBeNull();
  });

  it.each([
    ["one part", "staging.acme.com"],
    ["three parts", "staging.acme.com https://x.web.app extra"],
    ["http", "staging.acme.com http://x.web.app"],
    ["a path", "staging.acme.com https://x.web.app/path"],
    ["a port", "staging.acme.com https://x.web.app:8443"],
    ["credentials", "staging.acme.com https://u:p@x.web.app"],
    ["not a host", "staging_acme https://x.web.app"],
    ["a loop", "staging.acme.com https://staging.acme.com"],
  ])("refuses %s, naming the variable", (_label, raw) => {
    expect(() => parseStagingOldRoute(raw)).toThrow(STAGING_OLD_ROUTE_ENV);
  });
});
