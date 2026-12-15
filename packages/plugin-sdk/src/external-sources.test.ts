// SPDX-License-Identifier: MPL-2.0

/**
 * External data sources (#1990) — the `externalSources` declaration: which
 * addresses, tables and keys the manifest accepts, and that the one
 * projection carries it into the signed manifest.
 */

import { describe, expect, it } from "bun:test";
import {
  externalSourceUrlProblem,
  manifestFromDefinition,
  type PluginExternalSource,
  pluginManifest,
} from "./index.js";

const SOURCE: PluginExternalSource = {
  name: "updates",
  description: "Search updates from our public repository.",
  url: "https://raw.githubusercontent.com/example/updates/main/updates.json",
  schedule: "17 * * * *",
  maxBytes: 4_000_000,
  operation: "read_updates",
  fills: "updates",
  key: "entry_id",
  mode: "mirror",
  maxRows: 5000,
};

const UPDATES = {
  description: "One row per update.",
  columns: { entry_id: "string", title: "text", published_at: "timestamp" },
  direction: { adminOnly: { draft: false } },
  indexes: [["entry_id"]],
};

function manifest(over: {
  sources?: unknown[];
  tables?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}) {
  return pluginManifest.safeParse({
    slug: "updates-feed",
    version: "1.0.0",
    tier: 1,
    manifestFormat: 2,
    tables: over.tables ?? { updates: UPDATES },
    operations: ["read_updates"],
    requestedCapabilities: ["external_data"],
    externalSources: over.sources ?? [SOURCE],
    ...over.extra,
  });
}

function messages(r: ReturnType<typeof manifest>): string {
  return r.success ? "" : r.error.issues.map((i) => i.message).join("\n");
}

describe("pluginManifest — externalSources", () => {
  it("accepts a source that fills a table of the plugin's own content", () => {
    expect(messages(manifest({}))).toBe("");
    for (const direction of [
      { adminOnly: { draft: true } },
      { publish: { when: "release", columns: ["entry_id", "title"] } },
    ]) {
      expect(messages(manifest({ tables: { updates: { ...UPDATES, direction } } }))).toBe("");
    }
  });

  it("refuses an operation, a table or a key the plugin does not declare", () => {
    expect(messages(manifest({ sources: [{ ...SOURCE, operation: "nope" }] }))).toContain(
      `names the operation "nope", which operations does not declare`,
    );
    expect(messages(manifest({ sources: [{ ...SOURCE, fills: "other" }] }))).toContain(
      `fills "other", which tables does not declare`,
    );
    expect(messages(manifest({ sources: [{ ...SOURCE, key: "nope" }] }))).toContain(
      `"nope" is not a column of "updates"`,
    );
  });

  it("refuses a key that names no row, and a key without an index", () => {
    expect(messages(manifest({ sources: [{ ...SOURCE, key: "published_at" }] }))).toContain(
      "names no row by equality",
    );
    expect(
      messages(manifest({ tables: { updates: { ...UPDATES, indexes: undefined } } })),
    ).toContain(`Add indexes: [["entry_id"]] to the table`);
    // An index that only contains the key does not find a row by it.
    expect(
      messages(manifest({ tables: { updates: { ...UPDATES, indexes: [["title", "entry_id"]] } } })),
    ).toContain("needs an index that leads with it");
  });

  it("refuses tables visitors write, environment-scoped tables and approved or team writes", () => {
    const withDirection = (direction: unknown, more: Record<string, unknown> = {}) =>
      messages(manifest({ tables: { updates: { ...UPDATES, direction, ...more } } }));
    expect(
      withDirection(
        { collect: { within: "1h" } },
        { visitors: { insert: ["title"] }, retention: { live: "30d" }, dailyCap: 10 },
      ),
    ).toContain("a collect table: its rows come from visitors");
    expect(withDirection({ publish: { when: "now", columns: ["entry_id", "title"] } })).toContain(
      `a publish table with when: "now"`,
    );
    expect(withDirection(UPDATES.direction, { writes: "approved" })).toContain(
      `declared writes: "approved"`,
    );
    expect(withDirection(UPDATES.direction, { team: { update: ["title"] } })).toContain(
      "which the team may change",
    );
  });

  it("refuses two sources for one table and a name twice", () => {
    const second = { ...SOURCE, name: "more" };
    expect(messages(manifest({ sources: [SOURCE, second] }))).toContain(
      `sources "updates" and "more" both fill "updates"`,
    );
    expect(messages(manifest({ sources: [SOURCE, SOURCE] }))).toContain(
      `two sources are named "updates"`,
    );
  });

  it("refuses more sources, bytes and rows than a plugin may ask for", () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ ...SOURCE, name: `s${i}` }));
    expect(manifest({ sources: many }).success).toBe(false);
    expect(manifest({ sources: [{ ...SOURCE, maxBytes: 9 * 1024 * 1024 }] }).success).toBe(false);
    expect(manifest({ sources: [{ ...SOURCE, maxRows: 20_001 }] }).success).toBe(false);
    expect(manifest({ sources: [{ ...SOURCE, mode: "replace" }] }).success).toBe(false);
  });

  it("refuses a mail that the filled table would send, address or switch", () => {
    const mails = {
      notify: {
        description: "A new update.",
        on: { insert: "updates" },
        to: { field: "title" },
        template: { subject: "New update", text: ["A new update was published."] },
      },
    };
    expect(messages(manifest({ extra: { mails } }))).toContain(
      `mail "notify" fires on inserts into "updates", which the external source "updates" fills`,
    );
  });

  it("refuses a mail that fires on the operation that reads the document", () => {
    const mails = {
      notify: {
        description: "The feed was read.",
        on: { operation: "read_updates" },
        to: { recipient: true },
        template: { subject: "Read", text: ["The feed was read."] },
      },
    };
    expect(messages(manifest({ extra: { mails } }))).toContain(
      `mail "notify" fires on the operation "read_updates", which reads the external source "updates"`,
    );
  });

  it("refuses a table whose columns name rows of this site", () => {
    const columns = { ...UPDATES.columns, page: "ref:pages" };
    expect(messages(manifest({ tables: { updates: { ...UPDATES, columns } } }))).toContain(
      `whose column "page" is a ref column: a document from outside cannot name rows of this site`,
    );
  });

  it("is carried into the manifest by manifestFromDefinition", () => {
    const m = manifestFromDefinition({
      slug: "updates-feed",
      version: "1.0.0",
      tier: 1,
      manifestFormat: 2,
      tables: { updates: UPDATES } as never,
      operations: { read_updates: async () => ({ rows: [] }) },
      requestedCapabilities: ["external_data"],
      externalSources: [SOURCE],
    });
    expect(m.externalSources).toEqual([SOURCE]);
    // No sources: the manifest carries no empty list (its digest stays as it was).
    const none = manifestFromDefinition({
      slug: "updates-feed",
      version: "1.0.0",
      tier: 1,
      manifestFormat: 2,
      tables: {},
      operations: {},
      externalSources: [],
    });
    expect("externalSources" in none).toBe(false);
  });
});

describe("externalSourceUrlProblem", () => {
  it("accepts a public https address", () => {
    expect(externalSourceUrlProblem(SOURCE.url)).toBeNull();
    expect(externalSourceUrlProblem("https://example.org/feed.csv?lang=de")).toBeNull();
  });

  it.each([
    ["http://example.org/a.json", "must start with https://"],
    ["ftp://example.org/a.json", "must start with https://"],
    ["https://user:pw@example.org/a.json", "must not carry a user name or password"],
    ["https://example.org:8443/a.json", "must use the default port"],
    ["https://example.org/a.json#top", "must not carry a fragment"],
    ["https://10.0.0.5/a.json", "must name a host, not an IP address"],
    ["https://[::1]/a.json", "must name a host, not an IP address"],
    ["https://2130706433/a.json", "must name a host, not an IP address"],
    ["https://intranet/a.json", "must name a public host"],
    ["https://db.internal/a.json", "is no public host"],
    ["https://localhost/a.json", "must name a public host"],
    ["https://example.org/a.json?api_key=abc", `carries the parameter "api_key"`],
    ["https://example.org/a.json?Token=abc", `carries the parameter "Token"`],
    ["https://EXAMPLE.org/a.json", "must be written as a URL parser prints it"],
    ["not a url", "is not a URL"],
  ])("refuses %s", (url, problem) => {
    expect(externalSourceUrlProblem(url)).toContain(problem);
  });

  it("is applied to every declared source", () => {
    const r = manifest({ sources: [{ ...SOURCE, url: "http://example.org/a.json" }] });
    expect(messages(r)).toContain(`source "updates": the address must start with https://`);
  });
});
