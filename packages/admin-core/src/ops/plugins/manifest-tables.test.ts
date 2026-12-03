// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { manifestTableNames } from "./manifest-tables.js";

describe("the tables a manifest provisions (activation and uninstall previews)", () => {
  it("names a stored format-1 manifest's schema and adminSchema (installed before #1893)", () => {
    expect(manifestTableNames({ schema: { votes: {} }, adminSchema: { settings: {} } })).toEqual({
      admin: ["settings"],
      public: ["votes"],
    });
  });

  it("names every format-2 table in the admin, and the outside twins in public (#1893)", () => {
    expect(
      manifestTableNames({
        tables: {
          questions: { direction: { collect: { within: "1h" } } },
          subscribers: { direction: { both: { within: "1h", checks: {} } } },
          notices: { direction: { publish: { when: "now", columns: [] } } },
          settings: { direction: { publish: { when: "release", columns: [] } } },
          gaps: { direction: { adminOnly: { draft: false } } },
        },
      }),
    ).toEqual({
      admin: ["questions", "subscribers", "notices", "settings", "gaps"],
      public: ["questions", "subscribers", "notices"],
    });
  });
});
