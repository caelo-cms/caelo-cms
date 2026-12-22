// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  parseAndUpgradeModuleState,
  parseAndUpgradePageLayoutState,
  parseAndUpgradePageState,
  parseAndUpgradeTemplateState,
  SnapshotSchemaError,
} from "../snapshots/state-schemas.js";

describe("parseAndUpgradeModuleState", () => {
  it("accepts a valid v1 payload", () => {
    const r = parseAndUpgradeModuleState({
      schemaVersion: 1,
      slug: "hero",
      displayName: "Hero",
      html: "<p>x</p>",
      css: "",
      js: "",
      deletedAt: null,
    });
    expect(r.slug).toBe("hero");
  });

  it("falls back type to slug for a pre-0103 snapshot that lacks type", () => {
    // Snapshots written before migration 0103 have no `type` key. Revert
    // must restore the NOT NULL column the same way 0103 backfilled live
    // rows (type = slug), never empty/null. See state-schemas.ts.
    const r = parseAndUpgradeModuleState({
      schemaVersion: 1,
      slug: "button-mpqxq3ch",
      displayName: "Button",
      html: "<p>x</p>",
      css: "",
      js: "",
      deletedAt: null,
    });
    expect(r.type).toBe("button-mpqxq3ch");
  });

  it("preserves an explicit type when the snapshot carries one", () => {
    const r = parseAndUpgradeModuleState({
      schemaVersion: 1,
      slug: "button-mpqxq3ch",
      type: "button",
      displayName: "Button",
      html: "<p>x</p>",
      css: "",
      js: "",
      deletedAt: null,
    });
    expect(r.type).toBe("button");
  });

  it("carries description and kind (#1746), absent on older snapshots", () => {
    const base = {
      schemaVersion: 1,
      slug: "steps",
      displayName: "Steps",
      html: "<ol></ol>",
      css: "",
      js: "",
      deletedAt: null,
    };
    const r = parseAndUpgradeModuleState({ ...base, description: "Numbered steps", kind: "cta" });
    expect([r.description, r.kind]).toEqual(["Numbered steps", "cta"]);
    const older = parseAndUpgradeModuleState(base);
    expect([older.description, older.kind]).toEqual([undefined, undefined]);
    expect(() => parseAndUpgradeModuleState({ ...base, kind: "banner" })).toThrow(
      SnapshotSchemaError,
    );
  });

  it("carries a template copy's origin (#1893), null for the site's own, absent on older snapshots", () => {
    const base = {
      schemaVersion: 1,
      slug: "comments",
      displayName: "Comments",
      html: "<section></section>",
      css: "",
      js: "",
      deletedAt: null,
    };
    const origin = {
      pluginId: "18930b00-0000-4000-8000-0000000000c1",
      template: "comment-list",
      version: "1.0.0",
      digest: "a".repeat(64),
    };
    expect(parseAndUpgradeModuleState({ ...base, origin }).origin).toEqual(origin);
    expect(parseAndUpgradeModuleState({ ...base, origin: null }).origin).toBeNull();
    expect(parseAndUpgradeModuleState(base).origin).toBeUndefined();
    expect(() =>
      parseAndUpgradeModuleState({ ...base, origin: { ...origin, version: undefined } }),
    ).toThrow(SnapshotSchemaError);
  });

  it("throws SnapshotSchemaError when a required field is missing", () => {
    expect(() =>
      parseAndUpgradeModuleState({
        schemaVersion: 1,
        slug: "hero",
        // displayName missing
        html: "<p>x</p>",
        css: "",
        js: "",
        deletedAt: null,
      }),
    ).toThrow(SnapshotSchemaError);
  });

  it("throws on an unknown schemaVersion", () => {
    expect(() =>
      parseAndUpgradeModuleState({
        schemaVersion: 99,
        slug: "hero",
        displayName: "Hero",
        html: "<p>x</p>",
        css: "",
        js: "",
        deletedAt: null,
      }),
    ).toThrow(SnapshotSchemaError);
  });

  it("throws when schemaVersion is missing entirely", () => {
    expect(() =>
      parseAndUpgradeModuleState({
        slug: "hero",
        displayName: "Hero",
        html: "<p>x</p>",
        css: "",
        js: "",
        deletedAt: null,
      } as never),
    ).toThrow(SnapshotSchemaError);
  });
});

describe("parseAndUpgradeTemplateState", () => {
  it("accepts a v1 payload with blocks", () => {
    const r = parseAndUpgradeTemplateState({
      schemaVersion: 1,
      slug: "main",
      displayName: "Main",
      html: "<body></body>",
      css: "",
      deletedAt: null,
      blocks: [{ name: "content", displayName: "Content", position: 0 }],
    });
    expect(r.blocks).toHaveLength(1);
  });

  it("rejects an extra unknown key on a block", () => {
    expect(() =>
      parseAndUpgradeTemplateState({
        schemaVersion: 1,
        slug: "main",
        displayName: "Main",
        html: "<body></body>",
        css: "",
        deletedAt: null,
        blocks: [
          {
            name: "content",
            displayName: "Content",
            position: 0,
            extra: "noop",
          },
        ],
      }),
    ).toThrow(SnapshotSchemaError);
  });
});

describe("parseAndUpgradePageState", () => {
  it("refuses a snapshot without a short title (0358 backfilled every one)", () => {
    expect(() =>
      parseAndUpgradePageState({
        schemaVersion: 1,
        slug: "home",
        title: "Home",
        templateId: "11111111-1111-4111-8111-111111111111",
        status: "draft",
        version: 0,
        deletedAt: null,
        pageTypeId: "22222222-2222-4222-8222-222222222222",
        pageTypeConfirmed: true,
        properties: {},
        terms: [],
      }),
    ).toThrow(SnapshotSchemaError);
  });

  it("accepts a v1 payload", () => {
    const r = parseAndUpgradePageState({
      schemaVersion: 1,
      slug: "home",
      title: "Home",
      shortTitle: "Home",
      templateId: "11111111-1111-4111-8111-111111111111",
      status: "draft",
      version: 0,
      deletedAt: null,
      pageTypeId: "22222222-2222-4222-8222-222222222222",
      pageTypeConfirmed: true,
      properties: { teaser: "x" },
      terms: [],
    });
    expect(r.status).toBe("draft");
    expect(r.properties).toEqual({ teaser: "x" });
    expect(r.pageTypeConfirmed).toBe(true);
  });

  it("refuses a snapshot without pageTypeConfirmed (#1276: 0443 backfilled every one)", () => {
    expect(() =>
      parseAndUpgradePageState({
        schemaVersion: 1,
        slug: "home",
        title: "Home",
        shortTitle: "Home",
        templateId: "11111111-1111-4111-8111-111111111111",
        status: "draft",
        version: 0,
        deletedAt: null,
        pageTypeId: "22222222-2222-4222-8222-222222222222",
        properties: {},
        terms: [],
      }),
    ).toThrow(SnapshotSchemaError);
  });

  it("refuses a snapshot without a page type (0351 backfilled every one it could)", () => {
    expect(() =>
      parseAndUpgradePageState({
        schemaVersion: 1,
        slug: "home",
        title: "Home",
        templateId: "11111111-1111-4111-8111-111111111111",
        status: "draft",
        version: 0,
        deletedAt: null,
      }),
    ).toThrow(SnapshotSchemaError);
  });

  it("rejects a non-uuid templateId", () => {
    expect(() =>
      parseAndUpgradePageState({
        schemaVersion: 1,
        slug: "home",
        title: "Home",
        shortTitle: "Home",
        templateId: "not-a-uuid",
        status: "draft",
        version: 0,
        deletedAt: null,
        pageTypeId: "22222222-2222-4222-8222-222222222222",
        pageTypeConfirmed: true,
        properties: {},
        terms: [],
      }),
    ).toThrow(SnapshotSchemaError);
  });
});

describe("parseAndUpgradePageLayoutState", () => {
  it("accepts an empty layout", () => {
    const r = parseAndUpgradePageLayoutState({
      schemaVersion: 1,
      blocks: [],
    });
    expect(r.blocks).toEqual([]);
  });
});
