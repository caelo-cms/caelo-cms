// SPDX-License-Identifier: MPL-2.0

/**
 * #1729 — `ctx.ai` and `ctx.email` of a runtime-installed plugin through
 * the real Deno sandbox. The child gets a handle only when the host
 * attached one; the broker parses the wire arguments and hands them to the
 * host handle, which holds every rule (capabilities-brokered-calls.test.ts
 * and the integration tests cover those). Adversarial: a plugin cannot add
 * arguments that would name another plugin, a model or a sender, and
 * `send` carries a declared mail only (#1735): nothing of a free-form mail
 * crosses the wire.
 */

import { describe, expect, it } from "bun:test";
import type { PluginContext, PluginManifest } from "@caelo-cms/plugin-sdk";
import { sandboxMessage } from "./sandbox-protocol.js";
import { brokerSandboxCall, runSandbox } from "./sandbox-runtime.js";

const ID = "11111111-1111-4111-8111-111111111111";
const manifest: PluginManifest = {
  slug: "ai-mail-probe",
  version: "1.0.0",
  tier: 2,
  schema: {},
  operations: ["run"],
  hasStaticRender: false,
  hasBuildData: false,
  hasDeferrals: false,
  hasContentVariants: false,
  hasLinkResolve: false,
  hasShareImages: false,
  hasListResolve: false,
};
const base: PluginContext = {
  query: {
    insert: async () => ({ id: ID }),
    list: async () => [],
    update: async () => {},
    updateMany: async () => {},
    delete: async () => {},
    compareAndSwap: async () => true,
  },
  api: { list: async () => [], get: async () => null },
  theme: { tokens: {} },
  visitor: { id: null, publicUserId: null, ipHash: "", sessionToken: null },
  captcha: { requireProof: async () => true },
  invocation: { origin: "worker", actorId: ID },
};

/** What the host handles received, by method. */
function hostHandles() {
  const received: Array<{ method: string; args: unknown[] }> = [];
  const record =
    (method: string, answer: unknown) =>
    async (...args: unknown[]) => {
      received.push({ method, args });
      return answer;
    };
  return {
    received,
    ai: {
      complete: record("ai.complete", { text: "ok", inputTokens: 1, outputTokens: 1 }),
      generateObject: record("ai.generateObject", {
        object: { a: 1 },
        inputTokens: 1,
        outputTokens: 1,
      }),
    },
    email: {
      send: record("email.send", { sent: 1, skipped: {} }),
    },
  };
}

function run(body: string, extra: Record<string, unknown> = {}) {
  return runSandbox({
    source: `export default {slug:"ai-mail-probe",version:"1.0.0",tier:2,operations:{run:async(ctx)=>{${body}}}};`,
    manifest,
    operation: "run",
    args: {},
    context: { ...base, ...extra } as PluginContext,
    authorize: async () => {},
  });
}

describe("#1729 — ctx.ai and ctx.email in the sandbox", () => {
  it("are absent without the host's handles, so no call reaches the host", async () => {
    expect(await run("return [typeof ctx.ai, typeof ctx.email];")).toEqual([
      "undefined",
      "undefined",
    ]);
  });

  it("carry the plugin's options to the host handle unchanged", async () => {
    const host = hostHandles();
    const value = await run(
      `const t = await ctx.ai.complete({ system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 10 });
       const o = await ctx.ai.generateObject({ system: "s", messages: [], jsonSchema: { type: "object" } });
       return { t: t.text, o: o.object };`,
      { ai: host.ai, email: host.email },
    );
    expect(value).toEqual({ t: "ok", o: { a: 1 } });
    expect(host.received.map((r) => r.method)).toEqual(["ai.complete", "ai.generateObject"]);
    expect(host.received[0]?.args).toEqual([
      { system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 10 },
    ]);
  });

  it("send carries a declared mail to the host handle unchanged (#1735)", async () => {
    const host = hostHandles();
    const out = await run(
      `return ctx.email.send({ mail: "news", to: "a@example.com", values: { body: "<p>Hi</p>" }, unsubscribeRecipientId: "${ID}" });`,
      { email: host.email },
    );
    expect(out).toEqual({ sent: 1, skipped: {} });
    expect(host.received).toEqual([
      {
        method: "email.send",
        args: [
          {
            mail: "news",
            to: "a@example.com",
            values: { body: "<p>Hi</p>" },
            unsubscribeRecipientId: ID,
          },
        ],
      },
    ]);
  });

  it("a free-form mail never crosses: the wire and the broker refuse it (#1735)", async () => {
    const host = hostHandles();
    const refused = await run(
      `const out = [];
       const tries = [
         () => ctx.email.send({ to: "a@example.com", subject: "s", html: "<p>x</p>", text: "x" }),
         () => ctx.email.send({ mail: "news", to: "a@example.com", html: "<p>x</p>" }),
         () => ctx.email.send({ mail: "news", to: "a@example.com", from: "ceo@example.com" }),
         () => ctx.email.send({ mail: "news", to: "a@example.com" }, { plugin: "newsletter" }),
         () => ctx.email.send({ mail: "Not A Name" }),
         () => ctx.email.send({ mail: "news", token: "short" }),
         () => ctx.email.send({ mail: "news", values: { body: 42 } }),
       ];
       for (const attempt of tries) {
         try { await attempt(); out.push("passed"); } catch { out.push("refused"); }
       }
       return out;`,
      { email: host.email },
    );
    expect(refused).toEqual(Array(7).fill("refused"));
    // The broker refuses the same line when it is forged past the child.
    await expect(
      brokerSandboxCall({ ...base, email: host.email } as PluginContext, "email.send", [
        { to: "a@example.com", subject: "s", html: "x" },
      ]),
    ).rejects.toThrow();
    expect(host.received).toEqual([]);
    // A wire line may name the method; only its arguments are checked.
    expect(
      sandboxMessage.safeParse({ kind: "call", id: 0, method: "email.send", args: [{}] }).success,
    ).toBe(true);
  });

  it("has no other mail method: the old queue and unsubscribe link never cross (#1896)", async () => {
    const host = hostHandles();
    const seen = await run(
      `return [typeof ctx.email.queue, typeof ctx.email.unsubscribeLink, typeof ctx.email.send];`,
      { email: { ...host.email, queue: async () => {}, unsubscribeLink: async () => "x" } },
    );
    expect(seen).toEqual(["undefined", "undefined", "function"]);
    for (const method of ["email.queue", "email.unsubscribeLink"]) {
      expect(sandboxMessage.safeParse({ kind: "call", id: 0, method, args: [{}] }).success).toBe(
        false,
      );
      await expect(
        brokerSandboxCall({ ...base, email: host.email } as PluginContext, method, [{}]),
      ).rejects.toThrow();
    }
    expect(host.received).toEqual([]);
  });

  it("refuses arguments that would name another plugin, a model or a sender", async () => {
    const host = hostHandles();
    const refused = await run(
      `const out = [];
       const tries = [
         () => ctx.ai.complete({ system: "s", messages: [] }, { pluginId: "${ID}" }),
         () => ctx.ai.complete("not options"),
         () => ctx.email.send({ mail: "news", to: "a@example.com", unsubscribeRecipientId: "not-a-uuid" }),
       ];
       for (const attempt of tries) {
         try { await attempt(); out.push("passed"); } catch { out.push("refused"); }
       }
       return out;`,
      { ai: host.ai, email: host.email },
    );
    expect(refused).toEqual(Array(3).fill("refused"));
    expect(host.received).toEqual([]);
  });
});
