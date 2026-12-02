// SPDX-License-Identifier: MPL-2.0

/**
 * The gateway serves a plugin from the definition its manifest describes
 * (`declarativeDefinition`): every declaration a visitor's write acts on
 * must reach it, or the gateway silently does nothing with it. Epic #1893
 * part C: the declared `mails` (a gateway that attached a plugin without
 * them sent none of its visitor mails). Epic #1893: the manifest format
 * and the `tables` (a gateway without them ran a format-2 plugin's blocks
 * as format 1, on tables that do not exist).
 */

import { describe, expect, it } from "bun:test";
import { MANIFEST_FORMAT, type PluginManifest, pluginMails } from "@caelo-cms/plugin-sdk";
import { declarativeDefinition } from "./manifest-definition.js";
import { format2Tables } from "./tables/definition.js";

const mails = pluginMails.parse({
  confirm: {
    description: "Asks a new subscriber to confirm.",
    on: { operation: "subscribe" },
    to: { request: "email" },
    template: { subject: "Confirm", text: ["Please confirm on {{site.name}}."] },
  },
});

const manifest = {
  slug: "decl-probe",
  version: "1.0.0",
  tier: 2,
  schema: {},
  operations: [],
  mails,
  mailUnsubscribe: { operation: "leave", label: "Leave", done: "Done." },
} as unknown as PluginManifest;

describe("declarativeDefinition", () => {
  it("carries the declared mails and the unsubscribe link", () => {
    const d = declarativeDefinition(manifest);
    expect(d.mails).toEqual(mails);
    expect(d.mailUnsubscribe).toEqual(manifest.mailUnsubscribe);
  });

  it("leaves mails out when the manifest declares none", () => {
    const { mails: _none, ...rest } = manifest;
    expect("mails" in declarativeDefinition(rest as PluginManifest)).toBe(false);
  });

  it("carries a format-2 plugin's manifest format and tables", () => {
    const tables = {
      subscribers: {
        description: "Subscribers.",
        columns: { email: "email" },
        direction: { collect: { within: "1h" } },
        visitors: { insert: ["email"] },
        retention: { live: "30d" },
        dailyCap: 100,
      },
    };
    const d = declarativeDefinition({
      ...manifest,
      manifestFormat: MANIFEST_FORMAT,
      tables,
    } as unknown as PluginManifest);
    expect(format2Tables(d)).toEqual(tables as unknown as ReturnType<typeof format2Tables>);
    expect(format2Tables(declarativeDefinition(manifest))).toBeNull();
  });
});
