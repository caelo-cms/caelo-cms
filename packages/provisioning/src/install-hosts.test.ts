// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { adminHostLines, catchAllLines, stagingHostLines } from "./install-hosts.js";

const host = "staging.acme.test";

describe("stagingHostLines", () => {
  it("lists every record the staging host needs", () => {
    const out = stagingHostLines(
      {
        host,
        records: [
          { hostname: host, type: "A", value: "199.36.158.100" },
          { hostname: host, type: "TXT", value: "hosting-site=caelo-production-stg-abc123" },
        ],
        problem: null,
      },
      "acme-project",
    ).join("\n");
    expect(out).toContain(`https://${host}`);
    expect(out).toMatch(/A\s+staging\.acme\.test → 199\.36\.158\.100/);
    expect(out).toMatch(/TXT\s+staging\.acme\.test → hosting-site=caelo-production-stg-abc123/);
  });

  it("says why staging is not set up and what sets it up", () => {
    const out = stagingHostLines({ host, records: [], problem: "HTTP 403" }, "p").join("\n");
    expect(out).toContain("When the install ran, staging could not be set up: HTTP 403");
    expect(out).toContain("upgrade");
    // The record outlives the repair, so the lines point at the live state too.
    expect(out).toContain("Settings → Updates");
  });

  it("names the command that prints the records when none were reported", () => {
    const out = stagingHostLines({ host, records: [], problem: null }, "p").join("\n");
    expect(out).toContain("staging-domain enable");
  });
});

describe("adminHostLines", () => {
  it("names the current address and how to get admin.<domain> on gcp-firebase", () => {
    const out = adminHostLines({
      provider: "gcp-firebase",
      domain: "acme.test",
      adminUrl: "https://admin-x.a.run.app",
    }).join("\n");
    expect(out).toContain("Admin: https://admin-x.a.run.app");
    expect(out).toContain("https://admin.acme.test");
    expect(out).toContain("admin-domain enable");
  });

  it("names only the address on gcp, where the load balancer serves admin.<domain>", () => {
    expect(
      adminHostLines({
        provider: "gcp",
        domain: "acme.test",
        adminUrl: "https://admin.acme.test",
      }),
    ).toEqual(["Admin: https://admin.acme.test"]);
  });
});

it("explains why a catch-all record is not enough", () => {
  expect(catchAllLines("acme.test").join(" ")).toContain("*.acme.test");
});
