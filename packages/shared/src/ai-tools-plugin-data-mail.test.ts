// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the input schemas of the module-template and mail tools:
 * flat objects that still refuse every half-formed call with a message
 * naming the missing part.
 */

import { describe, expect, it } from "bun:test";
import {
  getMailDesignToolInput,
  insertModuleTemplateToolInput,
  listModuleTemplatesToolInput,
  previewMailToolInput,
  proposeSetGatewayMailToolInput,
  sendTestMailToolInput,
  setMailFrameToolInput,
  setMailTemplatesManyToolInput,
} from "./ai-tools.js";
import { MAIL_HTML_MAX_BYTES } from "./plugin-tables.js";

function messages(r: { success: boolean; error?: { issues: { message: string }[] } }): string {
  return (r.error?.issues ?? []).map((i) => i.message).join(" | ");
}

describe("insert_module_template", () => {
  const base = { plugin: "comments", template: "comment-list", displayName: "Comments" };

  it("adds to the library only, or places in the same call", () => {
    expect(insertModuleTemplateToolInput.safeParse(base).success).toBe(true);
    const placed = insertModuleTemplateToolInput.safeParse({
      ...base,
      target: "page",
      targetRef: "/blog/hello",
      blockName: "content",
      position: "bottom",
    });
    expect(placed.success).toBe(true);
  });

  it("asks for target when placement fields come without it", () => {
    const r = insertModuleTemplateToolInput.safeParse({ ...base, blockName: "content" });
    expect(messages(r)).toContain("name the `target` too");
  });

  it("asks for targetRef and blockName with a target", () => {
    const r = insertModuleTemplateToolInput.safeParse({ ...base, target: "layout" });
    expect(messages(r)).toContain("`targetRef` is required");
    expect(messages(r)).toContain("`blockName` is required");
  });

  it("refuses unknown fields and a bad slug", () => {
    expect(insertModuleTemplateToolInput.safeParse({ ...base, html: "<p>" }).success).toBe(false);
    expect(insertModuleTemplateToolInput.safeParse({ ...base, plugin: "Comments" }).success).toBe(
      false,
    );
  });
});

describe("list_module_templates and get_mail_design", () => {
  it("take an optional plugin filter", () => {
    expect(listModuleTemplatesToolInput.safeParse({}).success).toBe(true);
    expect(
      listModuleTemplatesToolInput.safeParse({ plugin: "forms", search: "entry" }).success,
    ).toBe(true);
    expect(getMailDesignToolInput.safeParse({}).success).toBe(true);
    expect(getMailDesignToolInput.safeParse({ all: true }).success).toBe(false);
  });
});

describe("set_mail_frame", () => {
  it("sets a frame or resets it with null", () => {
    expect(
      setMailFrameToolInput.safeParse({ html: "<table><tr><td>x</td></tr></table>" }).success,
    ).toBe(true);
    expect(setMailFrameToolInput.safeParse({ html: null }).success).toBe(true);
  });

  it("refuses a frame over the size limit", () => {
    const r = setMailFrameToolInput.safeParse({ html: "x".repeat(MAIL_HTML_MAX_BYTES + 1) });
    expect(r.success).toBe(false);
  });
});

describe("set_mail_templates_many", () => {
  const set = { plugin: "forms", mail: "receipt", subject: "Thanks", text: ["We got it."] };

  it("sets and resets in one call", () => {
    const r = setMailTemplatesManyToolInput.safeParse({
      items: [set, { plugin: "forms", mail: "new_submission", reset: true }],
    });
    expect(r.success).toBe(true);
  });

  it("refuses a reset that also carries a template", () => {
    const r = setMailTemplatesManyToolInput.safeParse({ items: [{ ...set, reset: true }] });
    expect(messages(r)).toContain("`reset: true` takes no");
  });

  it("asks for subject and text unless reset", () => {
    const r = setMailTemplatesManyToolInput.safeParse({
      items: [{ plugin: "forms", mail: "receipt", html: "<p>x</p>" }],
    });
    expect(messages(r)).toContain("`subject` is required");
    expect(messages(r)).toContain("`text` is required");
  });

  it("refuses the same mail twice", () => {
    const r = setMailTemplatesManyToolInput.safeParse({ items: [set, set] });
    expect(messages(r)).toContain("each plugin mail may appear only once");
  });
});

describe("preview_mail and send_test_mail", () => {
  it("take sample text keyed by placeholder", () => {
    const input = { plugin: "forms", mail: "receipt", values: { "row.author": "Ada" } };
    expect(previewMailToolInput.safeParse(input).success).toBe(true);
    expect(sendTestMailToolInput.safeParse(input).success).toBe(true);
    expect(previewMailToolInput.safeParse({ ...input, to: "x@example.com" }).success).toBe(false);
  });
});

describe("propose_set_gateway_mail", () => {
  it("needs one change besides the environment", () => {
    expect(
      proposeSetGatewayMailToolInput.safeParse({ environment: "live", teamPerHour: 30 }).success,
    ).toBe(true);
    const r = proposeSetGatewayMailToolInput.safeParse({ environment: "staging" });
    expect(messages(r)).toContain("name at least one setting");
  });

  it("refuses a sender that is not an address", () => {
    expect(
      proposeSetGatewayMailToolInput.safeParse({ environment: "live", fromAddress: "nobody" })
        .success,
    ).toBe(false);
  });
});
