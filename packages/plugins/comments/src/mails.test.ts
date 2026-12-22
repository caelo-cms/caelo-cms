// SPDX-License-Identifier: MPL-2.0

/** Epic #1893 part C — the comments plugin's mails pass the SDK's mail checks against the plugin itself. */

import { describe, expect, it } from "bun:test";
import { checkMails, type PluginConfigSchema, pluginMails } from "@caelo-cms/plugin-sdk";
import plugin from "./index.js";
import { commentsMails } from "./mails.js";

describe("comments mails", () => {
  it("are valid declarations that resolve against the plugin's table and config", () => {
    expect(pluginMails.safeParse(commentsMails).success).toBe(true);
    expect(plugin.mails).toBe(commentsMails);
    const issues: string[] = [];
    checkMails(
      {
        mails: commentsMails,
        tables: plugin.tables,
        config: plugin.config as PluginConfigSchema,
        requires: plugin.requires,
        requestedCapabilities: plugin.requestedCapabilities,
        capabilityConstraints: plugin.capabilityConstraints,
      },
      (path, message) => issues.push(`${path.join(".")}: ${message}`),
    );
    expect(issues).toEqual([]);
  });
});
