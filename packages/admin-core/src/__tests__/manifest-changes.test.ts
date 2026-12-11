// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { describeManifestChanges, undescribedArea } from "../ops/plugins/manifest-changes.js";

describe("#1420 — what a plugin release changes", () => {
  it("names added, removed and changed entries by their manifest name", () => {
    const changes = describeManifestChanges(
      {
        tools: [
          { name: "keep", description: "a" },
          { name: "gone", description: "b" },
        ],
      },
      {
        tools: [
          { name: "keep", description: "changed" },
          { name: "fresh", description: "c" },
        ],
      },
    );
    expect(changes).toEqual([
      { area: "AI tools", added: ["fresh"], removed: ["gone"], changed: ["keep"] },
    ]);
  });

  it("#1880 — shows what a render point reads, one line per read, so a new read is an added line", () => {
    const before = {
      renderOwnRows: {
        contributions: {
          byItem: [{ table: "page_variants", key: "page_id", group: "group_id" }],
          tables: ["locales"],
        },
      },
    };
    const after = {
      renderOwnRows: {
        contributions: {
          byItem: [{ table: "page_variants", key: "page_id", group: "group_id" }],
          tables: ["locales"],
          core: [{ operation: "pages.list_statuses", pages: "group" }],
        },
        contentVariants: { byLanguage: [{ table: "chrome_variants", column: "locale_code" }] },
      },
    };
    expect(describeManifestChanges(before, after)).toEqual([
      {
        area: "What each page it helps render reads: its own data and the site's",
        added: [
          "Content variants: its chrome_variants rows of the page's language (locale_code)",
          "Content variants: reads nothing it does not declare here",
          "Page head and sitemap: site data through pages.list_statuses of the pages of the page's group",
        ],
        removed: [],
        changed: [],
      },
    ]);
    // A read taken away is a removed line.
    expect(describeManifestChanges(after, before)[0]?.removed).toHaveLength(3);
  });

  it("#1970 — what a kind of list unit's overlay reads is a line of its own", () => {
    const listResolve = {
      byKey: [{ table: "list_value_translations", column: "address", as: "address" }],
      tables: ["locales"],
      core: [{ operation: "pages.list", pages: "scope" }],
    };
    const narrowed = {
      renderOwnRows: {
        listResolve: { ...listResolve, units: { source: { tables: ["locales"] } } },
      },
    };
    const [change] = describeManifestChanges({ renderOwnRows: { listResolve } }, narrowed);
    expect(change?.added).toEqual([
      "List rendering: the overlay of a plugin's list source reads only its own translations, its locales rows",
    ]);
    // Taken back, the unit reads everything again: a removed line.
    expect(
      describeManifestChanges(narrowed, { renderOwnRows: { listResolve } })[0]?.removed,
    ).toEqual(change?.added);
  });

  it("#1880 — an empty declaration is shown too: dropping it lifts the point's gate", () => {
    const gated = { renderOwnRows: { structuredData: {} } };
    expect(describeManifestChanges(gated, {})).toEqual([
      {
        area: "What each page it helps render reads: its own data and the site's",
        added: [],
        removed: ["Structured data of your pages: reads nothing it does not declare here"],
        changed: [],
      },
    ]);
  });

  it("#1880 — a distinct read whose predicate goes reads more, and shows as a changed read", () => {
    const filtered = {
      renderOwnRows: {
        listSources: {
          distinct: [{ table: "tags", column: "category", where: { visible: true } }],
        },
      },
    };
    const unfiltered = {
      renderOwnRows: { listSources: { distinct: [{ table: "tags", column: "category" }] } },
    };
    const [change] = describeManifestChanges(filtered, unfiltered);
    expect(change?.added).toEqual([expect.stringMatching(/tags\.category in use$/)]);
    expect(change?.removed).toEqual([
      expect.stringMatching(/tags\.category in use where visible = true$/),
    ]);
  });

  it("compares maps by key and treats a field that appears as added entries", () => {
    expect(describeManifestChanges({}, { mails: { notify: { description: "x" } } })).toEqual([
      { area: "Mails it sends, and to whom", added: ["notify"], removed: [], changed: [] },
    ]);
  });

  it("reports a flag as one change and ignores a flag that stays off", () => {
    expect(describeManifestChanges({}, { hasBuildData: false })).toEqual([]);
    expect(describeManifestChanges({ hasBuildData: false }, { hasBuildData: true })).toEqual([
      {
        area: "Data added to every page",
        added: [],
        removed: [],
        changed: ["Data added to every page"],
      },
    ]);
  });

  it("does not count the key order of stored jsonb as a change", () => {
    expect(
      describeManifestChanges(
        { workers: [{ name: "w", cron: "* * * * *" }] },
        { workers: [{ cron: "* * * * *", name: "w" }] },
      ),
    ).toEqual([]);
  });

  it("leaves the version to the approval itself", () => {
    expect(describeManifestChanges({ version: "1.0.0" }, { version: "2.0.0" })).toEqual([]);
  });

  it("names a permission a release gives up, which no approval list would show", () => {
    expect(
      describeManifestChanges(
        { requestedCapabilities: ["email", "ai_provider"] },
        { requestedCapabilities: ["email"] },
      ),
    ).toEqual([
      { area: "Permissions it asks for", added: [], removed: ["ai_provider"], changed: [] },
    ]);
  });

  it('names the tables that start or stop needing a person\'s approval (writes: "approved")', () => {
    const recipients = {
      description: "Who gets the mails.",
      columns: { form_slug: "string" },
      direction: { adminOnly: { draft: false } },
    };
    const gated = { ...recipients, writes: "approved" };
    expect(
      describeManifestChanges(
        { tables: { recipients, inbox: gated } },
        { tables: { recipients: gated, inbox: recipients } },
      ),
    ).toEqual([
      {
        area: "Its data tables, and which rows visitors send or see",
        added: [],
        removed: [],
        changed: ["inbox", "recipients"],
      },
      {
        area: "Tables only a person's approval changes",
        // The plugin may now change inbox on its own: the Owner reads it.
        added: ["recipients"],
        removed: ["inbox"],
        changed: [],
      },
    ]);
    // A new plugin's approval tables read as added; nothing else moves it.
    expect(describeManifestChanges({}, { tables: { recipients: gated } })).toContainEqual({
      area: "Tables only a person's approval changes",
      added: ["recipients"],
      removed: [],
      changed: [],
    });
    expect(
      describeManifestChanges({ tables: { recipients: gated } }, { tables: { recipients: gated } }),
    ).toEqual([]);
  });

  it("#1894: names a field this Caelo version cannot describe instead of leaving it out", () => {
    // A release offered on Settings → Updates is newer than the admin that
    // shows it; the digest the Owner approves covers the new field too.
    expect(
      describeManifestChanges(
        { tools: [{ name: "t" }] },
        { tools: [{ name: "t" }], visitorUploads: [{ name: "avatar" }], hasFuture: true },
      ),
    ).toEqual([
      {
        area: undescribedArea("hasFuture"),
        added: [],
        removed: [],
        changed: [undescribedArea("hasFuture")],
      },
      { area: undescribedArea("visitorUploads"), added: ["avatar"], removed: [], changed: [] },
    ]);
  });
});
