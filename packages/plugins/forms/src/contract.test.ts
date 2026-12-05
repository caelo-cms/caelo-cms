// SPDX-License-Identifier: MPL-2.0

/**
 * #1829 — what visitors may send is read from the form module's markup.
 * The reader keeps names, types, required flags and choices, and refuses
 * what would make the site accept something other than the form shows.
 */

import { describe, expect, it } from "bun:test";
import { extractForms, fieldDifferences, sameFields } from "./contract.js";
import { skillMarkup } from "./test-dom.js";

function only(html: string) {
  const forms = extractForms(html);
  expect(forms).toHaveLength(1);
  return forms[0] as (typeof forms)[number];
}

describe("extractForms", () => {
  it("reads the skill's form: names, types, required flags and the choices, not the placeholder line", () => {
    const form = only(skillMarkup());
    expect(form.problems).toEqual([]);
    expect(form.slug).toBe("enquiry");
    expect(form.fields).toEqual([
      { name: "name", label: "name", type: "text", required: true },
      { name: "email", label: "email", type: "email", required: true },
      {
        name: "enquiry_type",
        label: "enquiry_type",
        type: "select",
        required: true,
        options: ["sales", "support"],
      },
      { name: "message", label: "message", type: "textarea", required: true },
    ]);
  });

  it("groups radio buttons into one field with their values as choices", () => {
    const form = only(
      '<form data-caelo-form="callback" data-page-id="{{page.id}}"><input type="radio" name="when" value="morning" required>' +
        '<input type="radio" name="when" value="evening"><input type="checkbox" name="consent" required>' +
        '<input type="tel" name="phone"><input type="search" name="q"><button type="submit">Go</button></form>',
    );
    expect(form.problems).toEqual([]);
    expect(form.fields).toEqual([
      {
        name: "when",
        label: "when",
        type: "radio",
        required: true,
        options: ["morning", "evening"],
      },
      { name: "consent", label: "consent", type: "checkbox", required: true },
      { name: "phone", label: "phone", type: "tel" },
      { name: "q", label: "q", type: "text" },
    ]);
  });

  it("ignores markup outside the form, comments and buttons", () => {
    const form = only(
      '<input name="outside"><!-- <input name="commented"> --><form data-caelo-form="a">' +
        '<input name="inside"><input type="submit" value="Send"><button type="submit">x</button></form>',
    );
    expect(form.fields.map((f) => f.name)).toEqual(["inside"]);
  });

  it("finds nothing in a module without a form of this plugin", () => {
    expect(extractForms('<form action="/search"><input name="q"></form><p>Hi</p>')).toEqual([]);
  });

  const refused: [string, string, string][] = [
    ["a templated field name", '<input name="{{field_name}}">', "literally"],
    ["a field without a name", '<input type="text">', "Give every field"],
    ["the spam trap field", '<input name="hp_address">', "spam trap"],
    ["a file field", '<input type="file" name="cv">', "files"],
    ["a password field", '<input type="password" name="pw">', "passwords"],
    ["one name twice", '<input name="a"><textarea name="a"></textarea>', "used twice"],
    [
      "an option without a value",
      '<select name="t"><option>{{site_text.x}}</option></select>',
      "value attribute",
    ],
    [
      "a templated choice",
      '<select name="t"><option value="{{value}}">x</option></select>',
      "literally",
    ],
    [
      "a select with only the placeholder",
      '<select name="t"><option value="">-</option></select>',
      "at least one choice",
    ],
    [
      "a multiple select",
      '<select name="t" multiple><option value="a">a</option></select>',
      "multiple",
    ],
    ["a radio without a value", '<input type="radio" name="r">', "radio button"],
    [
      "a duplicate choice",
      '<select name="t"><option value="a">1</option><option value="a">2</option></select>',
      "twice",
    ],
    ["a section inside the form", '{{#items}}<input name="a">{{/items}}', "no {{#"],
    ["a partial inside the form", '<input name="a">{{>extra}}', "no {{#"],
  ];
  for (const [label, inner, expected] of refused) {
    it(`refuses ${label}`, () => {
      const form = only(`<form data-caelo-form="t">${inner}</form>`);
      expect(form.problems.join(" ")).toContain(expected);
    });
  }

  it("refuses a form that names no page (the inbox could not say where a message came from)", () => {
    for (const open of [
      '<form data-caelo-form="a">',
      '<form data-caelo-form="a" data-page-id="/contact">',
    ]) {
      const form = only(`${open}<input name="x"></form>`);
      expect(form.problems.join(" ")).toContain('data-page-id="{{page.id}}"');
    }
    expect(
      only(
        `<form data-caelo-form="a" data-page-id="${"11111111-1111-4111-8111-111111111111"}"><input name="x"></form>`,
      ).problems,
    ).toEqual([]);
  });

  it("refuses a slug that is no lower-case word list, and a form without fields", () => {
    const form = only('<form data-caelo-form="Contact Form"></form>');
    expect(form.problems.join(" ")).toContain("lower-case");
    expect(form.problems.join(" ")).toContain("at least one named field");
  });

  it("reads the mail setting: answers only when the form says so (epic #1893)", () => {
    expect(only(skillMarkup()).mailAnswers).toBe(true);
    const notice = only(
      skillMarkup().replace('data-form-mail="answers"', 'data-form-mail="notice"'),
    );
    expect([notice.mailAnswers, notice.problems]).toEqual([false, []]);
    const none = only(skillMarkup().replace(' data-form-mail="answers"', ""));
    expect([none.mailAnswers, none.problems]).toEqual([false, []]);
    const wrong = only(skillMarkup().replace('data-form-mail="answers"', 'data-form-mail="all"'));
    expect(wrong.problems.join(" ")).toContain('"answers"');
  });

  it("refuses a form left open before another form", () => {
    const forms = extractForms(
      '<form data-caelo-form="a"><input name="x"><form data-caelo-form="b"><input name="y"></form>',
    );
    expect(forms[0]?.problems.join(" ")).toContain("cannot be nested");
  });
});

describe("sameFields / fieldDifferences", () => {
  const a = only(skillMarkup()).fields;

  it("treats the same fields in another order as the same", () => {
    expect(sameFields(a, [...a].reverse())).toBe(true);
  });

  it("names what a change of the markup changed", () => {
    const changed = only(
      skillMarkup()
        .replace('<option value="support">', '<option value="press">')
        .replace('name="message" required', 'name="message"')
        .replace('<button type="submit">', '<input type="tel" name="phone"><button type="submit">'),
    ).fields;
    expect(sameFields(changed, a)).toBe(false);
    expect(fieldDifferences(changed, a)).toEqual([
      "new in the markup: phone",
      "enquiry_type offers other choices",
      "message is now optional",
    ]);
  });
});

describe("extractForms skips what is no markup", () => {
  it("reads no field inside comments or script/style bodies, nested or unclosed", () => {
    const form = extractForms(
      '<form data-caelo-form="a"><input name="real">' +
        '<!-- <input name="c1"> <!-- <input name="c2"> --> ' +
        '<script>var s = "<input name=\\"s1\\">";</script><STYLE>x{} /* <input name="s2"> */</STYLE >' +
        '<input name="after"></form><!-- <input name="open"',
    )[0];
    expect(form?.fields.map((f) => f.name)).toEqual(["real", "after"]);
  });
});
