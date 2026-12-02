// SPDX-License-Identifier: MPL-2.0

/**
 * The gateway serves a plugin from the definition its manifest describes
 * (`declarativeDefinition`): every declaration a visitor's write acts on
 * must reach it, or the gateway silently does nothing with it. Epic #1893
 * part C: the declared `mails` (a gateway that attached a plugin without
 * them sent none of its visitor mails).
 */

import { describe, expect, it } from "bun:test";
import { type PluginManifest, pluginMails } from "@caelo-cms/plugin-sdk";
import { declarativeDefinition } from "./manifest-definition.js";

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
});
