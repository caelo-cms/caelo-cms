// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { groupInstallations, shortUtc, versionOf } from "./plugin-installations.js";

const row = (
  pluginId: string,
  slug: string,
  status: string,
  submittedAt: string,
  installed = status === "active",
) => ({
  id: `${slug}-${status}-${submittedAt}`,
  pluginId,
  slug,
  status,
  submittedAt,
  installed,
});

describe("groupInstallations (#2047)", () => {
  it("makes one entry per plugin: what runs, what waits, what came before", () => {
    // searchVIU's search-ai-updates on 2026-12-17: six versions in a day.
    const rows = [
      row("p1", "search-ai-updates", "active", "2026-12-17T15:00:00Z"),
      row("p1", "search-ai-updates", "retired", "2026-12-17T14:00:00Z"),
      row("p1", "search-ai-updates", "retired", "2026-12-17T12:00:00Z"),
      row("p1", "search-ai-updates", "pending", "2026-12-17T16:00:00Z"),
      row("p1", "search-ai-updates", "pending", "2026-12-17T15:30:00Z"),
    ];
    const [entry, ...rest] = groupInstallations(rows);
    expect(rest).toEqual([]);
    expect(entry?.current?.submittedAt).toBe("2026-12-17T15:00:00Z");
    expect(entry?.waiting?.submittedAt).toBe("2026-12-17T16:00:00Z");
    expect(entry?.history.map((h) => [h.row.submittedAt, h.note])).toEqual([
      // A pending version a newer one replaced before anyone reviewed it.
      ["2026-12-17T15:30:00Z", "superseded"],
      ["2026-12-17T14:00:00Z", "replaced"],
      ["2026-12-17T12:00:00Z", "replaced"],
    ]);
  });

  it("takes an approved version whose activation did not complete as the current one", () => {
    const [entry] = groupInstallations([row("p1", "a", "approved", "2026-12-17T10:00:00Z")]);
    expect(entry?.current?.status).toBe("approved");
    expect(entry?.waiting).toBeNull();
  });

  it("takes the installed version a revoke retired as the current one, switched off", () => {
    // plugins.revoke_capability retires the running version and disables the plugin.
    const [entry] = groupInstallations([
      row("p1", "a", "retired", "2026-12-17T10:00:00Z", true),
      row("p1", "a", "retired", "2026-12-16T10:00:00Z", false),
    ]);
    expect(entry?.current?.submittedAt).toBe("2026-12-17T10:00:00Z");
    expect(entry?.history.map((h) => h.row.submittedAt)).toEqual(["2026-12-16T10:00:00Z"]);
  });

  it("a pending version submitted before the one approved since is no update (Codex, #2048)", () => {
    // 1.0.1 and 1.0.2 were submitted, the Owner approved 1.0.2; 1.0.1 stays
    // `pending` in the database.
    const [entry] = groupInstallations([
      row("p1", "a", "active", "2026-12-17T11:00:00Z"),
      row("p1", "a", "pending", "2026-12-17T10:00:00Z"),
    ]);
    expect(entry?.waiting).toBeNull();
    expect(entry?.history.map((h) => [h.row.status, h.note])).toEqual([["pending", "superseded"]]);
    // A pending version submitted after the running one is an update.
    const [later] = groupInstallations([
      row("p1", "a", "active", "2026-12-17T11:00:00Z"),
      row("p1", "a", "pending", "2026-12-17T12:00:00Z"),
    ]);
    expect(later?.waiting?.submittedAt).toBe("2026-12-17T12:00:00Z");
  });

  it("orders two submissions within one second by their microseconds (Codex, #2048)", () => {
    const [entry] = groupInstallations([
      row("p1", "a", "active", "2026-12-17T11:00:00.100000Z"),
      row("p1", "a", "pending", "2026-12-17T11:00:00.900000Z"),
    ]);
    expect(entry?.waiting?.submittedAt).toBe("2026-12-17T11:00:00.900000Z");
  });

  it("an approved update that did not start stays actionable beside the running version (Codex, #2048)", () => {
    const [entry] = groupInstallations([
      row("p1", "a", "active", "2026-12-17T10:00:00Z"),
      row("p1", "a", "approved", "2026-12-17T11:00:00Z"),
      row("p1", "a", "pending", "2026-12-17T10:30:00Z"),
    ]);
    expect(entry?.current?.status).toBe("active");
    expect(entry?.starting?.status).toBe("approved");
    // Submitted before the approved update: superseded, not waiting.
    expect(entry?.waiting).toBeNull();
    expect(entry?.history.map((h) => h.note)).toEqual(["superseded"]);
  });

  it("a first submission waits, with nothing current", () => {
    const [entry] = groupInstallations([row("p1", "new", "pending", "2026-12-17T10:00:00Z")]);
    expect(entry?.current).toBeNull();
    expect(entry?.waiting?.status).toBe("pending");
    expect(entry?.history).toEqual([]);
  });

  it("lists plugins with a waiting review first, newest first, then the others by slug", () => {
    const entries = groupInstallations([
      row("p1", "zeta", "active", "2026-12-01T00:00:00Z"),
      row("p2", "alpha", "active", "2026-12-02T00:00:00Z"),
      row("p3", "older-wait", "pending", "2026-12-03T00:00:00Z"),
      row("p4", "newer-wait", "pending", "2026-12-04T00:00:00Z"),
    ]);
    expect(entries.map((e) => e.slug)).toEqual(["newer-wait", "older-wait", "alpha", "zeta"]);
  });
});

describe("versionOf and shortUtc", () => {
  it("read a manifest's version and write a date for the page", () => {
    expect(versionOf({ version: "1.3.1" })).toBe("1.3.1");
    expect(versionOf(null)).toBe("?");
    expect(shortUtc("2026-12-17T14:05:09Z")).toBe("2026-12-17 14:05 UTC");
    expect(shortUtc("2026-12-17T14:05:09.123456Z")).toBe("2026-12-17 14:05 UTC");
    expect(shortUtc(null)).toBeNull();
  });
});
