// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the mails declared on an insert the team makes in the
 * admin: who may trigger them (the origins of email-handle.ts, no import,
 * the `email` grant) and what reaches the sender (each mail with its row,
 * `unless` honoured, a link mail left to the code). The wiring through the
 * storage handle runs on Postgres in team-insert.integration.test.ts.
 */

import { describe, expect, it } from "bun:test";
import type {
  PluginDefinition,
  PluginInvocation,
  PluginInvocationOrigin,
} from "@caelo-cms/plugin-sdk";
import type { LoadedPlugin, PluginHostInfra } from "../dispatch.js";
import { sendTeamInsertMails } from "./team-insert.js";

const actorId = "00000000-0000-0000-0000-00000000ffff";

const mails = {
  received: {
    description: "Tells the team of a new case.",
    on: { insert: "cases", unless: { urgent: false } },
    to: { team: "notify" },
    template: { subject: "New case", text: ["A case came in."] },
  },
  logged: {
    description: "Tells the team a case was logged.",
    on: { insert: "cases" },
    to: { team: "notify" },
    template: { subject: "Logged", text: ["Logged."] },
  },
  confirm: {
    description: "Asks the reporter to confirm (its token is the code's).",
    on: { insert: "cases" },
    to: { field: "email" },
    link: "confirm",
    template: { subject: "Confirm", text: ["{{link.url}}"] },
  },
  other_table: {
    description: "On another table.",
    on: { insert: "notes" },
    to: { team: "notify" },
    template: { subject: "Note", text: ["Note."] },
  },
};

function plugin(provenance: LoadedPlugin["provenance"], capabilities: string[]): LoadedPlugin {
  return {
    pluginId: "11111111-1111-4111-8111-111111111111",
    slug: "insert-probe",
    version: "1.0.0",
    tier: provenance === "runtime-authored" ? 2 : 1,
    provenance,
    pluginActorId: actorId,
    ...(provenance === "runtime-authored"
      ? {
          externalApproval: {
            artifactDigest: "d".repeat(64),
            grantIds: ["1"],
            capabilities: capabilities as never,
            systemActorId: actorId,
          },
        }
      : {}),
    definition: {
      slug: "insert-probe",
      version: "1.0.0",
      tier: provenance === "runtime-authored" ? 2 : 1,
      manifestFormat: 2,
      tables: {},
      operations: {},
      requestedCapabilities: capabilities,
      mails,
    } as unknown as PluginDefinition,
  };
}

/** An admin whose sender records what reached it; `fail` names mails it throws on. */
function admin(fail: readonly string[] = []) {
  const reached: Array<{ mail: string; row: unknown }> = [];
  const infra = {
    adapter: { hasAdminDatabase: true } as never,
    registry: {} as never,
    mailSender: {
      send: async (
        _p: LoadedPlugin,
        _i: PluginInvocation,
        args: { mail: string; row?: unknown },
      ) => {
        if (fail.includes(args.mail)) throw new Error(`no team set for "${args.mail}"`);
        reached.push({ mail: args.mail, row: args.row });
        return { sent: 1, skipped: {} };
      },
    },
  } satisfies PluginHostInfra;
  return { infra, reached };
}

const at = (origin: PluginInvocationOrigin, extra: Partial<PluginInvocation> = {}) =>
  ({ origin, actorId, ...extra }) as PluginInvocation;

const urgent = { title: "Broken", urgent: true, email: "a@example.com" };
const routine = { title: "Question", urgent: false, email: "b@example.com" };

describe("sendTeamInsertMails", () => {
  for (const provenance of ["release-signed", "runtime-authored"] as const) {
    it(`${provenance}: sends each row's mails from a decided call, honouring unless`, async () => {
      for (const origin of ["worker", "owner-panel", "approved", "system"] as const) {
        const { infra, reached } = admin();
        await sendTeamInsertMails(plugin(provenance, ["email"]), infra, at(origin), "cases", [
          urgent,
          routine,
        ]);
        // The link mail is the code's to send; the other table's is not this insert's.
        expect(reached).toEqual([
          { mail: "received", row: urgent },
          { mail: "logged", row: urgent },
          { mail: "logged", row: routine },
        ]);
      }
    });

    it(`${provenance}: mails no one from a chat, a render, a feed, a batch or an import`, async () => {
      const { infra, reached } = admin();
      for (const origin of ["chat", "render", "feed", "batch"] as const)
        await sendTeamInsertMails(plugin(provenance, ["email"]), infra, at(origin), "cases", [
          urgent,
        ]);
      await sendTeamInsertMails(
        plugin(provenance, ["email"]),
        infra,
        at("approved", { importId: "22222222-2222-4222-8222-222222222222" }),
        "cases",
        [urgent],
      );
      expect(reached).toEqual([]);
    });

    it(`${provenance}: mails no one without the email grant`, async () => {
      const { infra, reached } = admin();
      await sendTeamInsertMails(plugin(provenance, []), infra, at("worker"), "cases", [urgent]);
      expect(reached).toEqual([]);
    });
  }

  it("keeps the insert's result when a mail fails: the next mail still goes out", async () => {
    const { infra, reached } = admin(["received"]);
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      await sendTeamInsertMails(plugin("release-signed", ["email"]), infra, at("worker"), "cases", [
        urgent,
      ]);
    } finally {
      console.error = original;
    }
    expect(reached).toEqual([{ mail: "logged", row: urgent }]);
    expect(logged.join("\n")).toContain('mail "received" on an insert into "cases" was not sent');
  });
});
