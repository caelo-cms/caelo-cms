// SPDX-License-Identifier: MPL-2.0

/**
 * The browser side of the forms plugin (#1829).
 *
 * It reaches the page through `clientFiles`, the channel that runs on a
 * built page; the Web Component the plugin used to declare never did
 * (#455), which is why a placed form showed nothing.
 *
 * It binds to the form module the AI writes (`contract.ts` has the full
 * markup contract) and creates no text of its own: the messages are the
 * module's elements, in the site's words. Per form it
 *   - checks the contract and reports a missing piece to the console,
 *     naming the attribute it expected, and leaves such a form hidden: a
 *     form that cannot tell the visitor what happened is worse than none;
 *   - fills fields marked `data-form-prefill` from the page's address
 *     (`/contact/?type=sales` preselects a choice), a choice only when the
 *     form offers it;
 *   - adds the spam trap field (kept off-screen by `runtime.css`) and
 *     shows the form, which the module ships `hidden` so a page without
 *     JavaScript shows no form that cannot send;
 *   - on submit: lets the browser check the fields, shows that the message
 *     is on its way (the button disabled and marked busy, `aria-busy`,
 *     `data-state="sending"` and the module's optional `[data-form-busy]`
 *     text, #1864), solves the gateway's proof-of-work for `forms.submit`
 *     (`<challenge>|forms.submit|<nonce>`), sends `{formSlug, pageId,
 *     data}` to `/api/plugin/forms/submit` and shows exactly one of the
 *     two outcome messages. Sending gives up after {@link SEND_LIMIT_MS}
 *     (a proof of work set too hard for a phone, a gateway that does not
 *     answer) and shows the error message, so a visitor never waits at a
 *     button that seems dead.
 *
 * Visitor input never reaches the DOM: the runtime only reads values and
 * toggles `hidden`. It starts at DOMContentLoaded and sends the visitor's
 * consent decision with every call (the gateway removes a visitor id a
 * call without one carries, which other plugins rely on). Pages without a
 * form stop at the first line: this file loads on every page.
 */

import { HONEYPOT_FIELD_NAME } from "@caelo-cms/plugin-component-kit";
import { FORMS_CONTRACT as C } from "./contract.js";
import { RUNTIME_LOGIC } from "./runtime-logic.js";

/** How long one send may take, proof of work included, before the form shows its error. */
export const SEND_LIMIT_MS = 30_000;

/**
 * Behaviour CSS only, the look is the module's: the spam trap stays out
 * of sight, `hidden` hides the form and the messages even when the site
 * styles them with a `display` of its own, and a busy button shows that
 * the message is on its way even in a module without a busy text.
 */
export const RUNTIME_CSS =
  `form[${C.form}] input[name="${HONEYPOT_FIELD_NAME}"]{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden;opacity:0}` +
  `form[${C.form}][hidden],form[${C.form}] [${C.busy}][hidden],form[${C.form}] [${C.sent}][hidden],form[${C.form}] [${C.error}][hidden]{display:none}` +
  `form[${C.form}][aria-busy="true"] [type="submit"]{cursor:progress;opacity:.6}`;

const LOGIC = RUNTIME_LOGIC.map((f) => f.toString()).join("\n");

/** Sent as `runtime.js` (`clientFiles`, reviewed with the plugin, #1729). */
export const FORMS_RUNTIME_JS = `(function () {
  "use strict";
  var forms = document.querySelectorAll("form[${C.form}]");
  if (forms.length === 0) return;

  var HONEYPOT = ${JSON.stringify(HONEYPOT_FIELD_NAME)};
  var SEND_LIMIT_MS = ${SEND_LIMIT_MS};
  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
${LOGIC}

  function warn(msg) {
    if (typeof console !== "undefined" && console.warn) console.warn("[caelo-forms] " + msg);
  }

  function headers(json) {
    var h = json ? { "Content-Type": "application/json" } : {};
    var consent = window.caeloConsent;
    var decision =
      consent && typeof consent.decisionHeader === "function" ? consent.decisionHeader() : null;
    if (decision) h["x-caelo-consent"] = decision;
    return h;
  }

  function hex(buf) {
    return Array.prototype.map
      .call(new Uint8Array(buf), function (b) { return b.toString(16).padStart(2, "0"); })
      .join("");
  }

  // The gateway's proof-of-work, bound to forms.submit (#1332). 204 = the
  // Owner turned the captcha off: no proof.
  function proof(deadline) {
    return fetch("/api/captcha/challenge", { credentials: "same-origin", headers: headers(false) })
      .then(function (res) {
        if (res.status === 204) return null;
        if (!res.ok) throw new Error("captcha challenge " + res.status);
        return res.json().then(function (env) {
          if (!env.ok || !env.data) throw new Error("captcha challenge malformed");
          return solve(env.data.challenge, env.data.target, deadline);
        });
      });
  }

  function solve(challenge, target, deadline) {
    var enc = new TextEncoder();
    var n = 0;
    function next() {
      if (n > 5000000) throw new Error("proof-of-work exceeded its budget");
      if (n % 256 === 0 && Date.now() > deadline)
        throw new Error("proof-of-work for target " + target + " took longer than " + SEND_LIMIT_MS / 1000 + " s: lower the captcha's proof-of-work target prefix");
      var nonce = n.toString(16);
      n += 1;
      return crypto.subtle
        .digest("SHA-256", enc.encode(challenge + "|forms.submit|" + nonce))
        .then(function (d) {
          // The gateway's meetsPowTarget: the first digits at most the target.
          return hex(d).slice(0, target.length) <= target
            ? { challenge: challenge, nonce: nonce }
            : next();
        });
    }
    return next();
  }

  function fieldsOf(form) {
    var out = [];
    form.querySelectorAll("input[name], select[name], textarea[name]").forEach(function (el) {
      if (el.getAttribute("name") === HONEYPOT) return;
      out.push(el);
    });
    return out;
  }

  function typeOf(el) {
    var tag = String(el.tagName || "").toLowerCase();
    if (tag === "select" || tag === "textarea") return tag;
    return String(el.getAttribute("type") || "text").toLowerCase();
  }

  function prefill(form) {
    var search = window.location ? window.location.search : "";
    if (!search) return;
    form.querySelectorAll("[${C.prefill}]").forEach(function (el) {
      var name = el.getAttribute("name") || "";
      var value = prefillValueOf(search, el.getAttribute("${C.prefill}") || "", name);
      if (value === null) return;
      var type = typeOf(el);
      if (type === "checkbox") {
        el.checked = prefillTicks(value);
      } else if (type === "radio") {
        form.querySelectorAll('input[type="radio"]').forEach(function (r) {
          if (r.getAttribute("name") === name && r.getAttribute("value") === value) r.checked = true;
        });
      } else if (type === "select") {
        var offered = false;
        el.querySelectorAll("option").forEach(function (o) {
          if (o.getAttribute("value") === value) offered = true;
        });
        if (offered) el.value = value;
        else warn("the address asks for the choice '" + value + "' in '" + name + "', which the form does not offer");
      } else {
        el.value = value;
      }
    });
  }

  function mount(form) {
    var slug = form.getAttribute("${C.form}") || "";
    var pageId = form.getAttribute("${C.pageId}") || "";
    var submit = form.querySelector('[type="submit"]');
    var status = form.querySelector("[${C.status}]");
    // Optional: the module's "sending" text (#1864).
    var busy = status ? status.querySelector("[${C.busy}]") : null;
    var sent = status ? status.querySelector("[${C.sent}]") : null;
    var failed = status ? status.querySelector("[${C.error}]") : null;
    var missing = [];
    if (!slug) missing.push("a slug in ${C.form}");
    if (!submit) missing.push('a button type="submit"');
    if (!status) missing.push("[${C.status}]");
    if (!sent) missing.push("[${C.sent}] inside [${C.status}]");
    if (!failed) missing.push("[${C.error}] inside [${C.status}]");
    // The inbox names the page a message came from: {{page.id}} renders it.
    if (!UUID.test(pageId)) missing.push('${C.pageId}="{{page.id}}" on the form');
    // Never let the browser send the form itself: it would put the message
    // into the page's address and reach no one.
    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      if (missing.length > 0) return;
      if (typeof form.reportValidity === "function" && !form.reportValidity()) return;
      send();
    });
    if (missing.length > 0) {
      warn("the form '" + slug + "' lacks " + missing.join(", ") + "; it stays hidden");
      return;
    }
    if (!form.querySelector('[name="' + HONEYPOT + '"]')) {
      var trap = document.createElement("input");
      trap.setAttribute("name", HONEYPOT);
      trap.setAttribute("tabindex", "-1");
      trap.setAttribute("autocomplete", "off");
      trap.setAttribute("aria-hidden", "true");
      form.appendChild(trap);
    }
    // The outcome must reach screen readers too, whatever the module wrote.
    if (!status.getAttribute("role")) status.setAttribute("role", "status");
    if (!status.getAttribute("aria-live")) status.setAttribute("aria-live", "polite");
    sent.hidden = true;
    failed.hidden = true;
    if (busy) busy.hidden = true;
    prefill(form);
    form.hidden = false;

    function announce(state) {
      status.setAttribute("data-state", state);
      if (busy) busy.hidden = state !== "sending";
      sent.hidden = state !== "sent";
      failed.hidden = state !== "error";
    }

    function send() {
      var deadline = Date.now() + SEND_LIMIT_MS;
      submit.disabled = true;
      form.setAttribute("aria-busy", "true");
      announce("sending");
      var controls = fieldsOf(form).map(function (el) {
        return {
          name: el.getAttribute("name") || "",
          type: typeOf(el),
          value: el.value == null ? "" : String(el.value),
          checked: el.checked === true,
        };
      });
      var trapField = form.querySelector('[name="' + HONEYPOT + '"]');
      var body = { formSlug: slug, pageId: pageId, data: formDataOf(controls) };
      body[HONEYPOT] = trapField ? trapField.value : "";
      var abort = typeof AbortController === "function" ? new AbortController() : null;
      var timer = null;
      proof(deadline)
        .then(function (p) {
          if (p) body._caelo_captcha = p;
          // What is left of the limit bounds the request too.
          if (abort) timer = setTimeout(function () { abort.abort(); }, Math.max(0, deadline - Date.now()));
          return fetch("/api/plugin/forms/submit", {
            method: "POST",
            headers: headers(true),
            credentials: "same-origin",
            body: JSON.stringify(body),
            signal: abort ? abort.signal : undefined,
          });
        })
        .then(function (res) { return res.json(); })
        .then(function (json) {
          if (!json.ok) {
            var e = json.error || {};
            throw new Error((e.kind || "refused") + (e.message ? ": " + e.message : ""));
          }
          announce("sent");
          form.reset();
        })
        .catch(function (e) {
          warn("the form '" + slug + "' was not sent: " + e);
          announce("error");
        })
        .then(function () {
          if (timer !== null) clearTimeout(timer);
          submit.disabled = false;
          form.removeAttribute("aria-busy");
        });
    }
  }

  var started = false;
  function start() {
    if (started) return;
    started = true;
    forms.forEach(mount);
  }
  if (document.readyState === "complete" || document.readyState === "interactive") {
    start();
  } else {
    document.addEventListener("DOMContentLoaded", start);
    window.addEventListener("load", start);
  }
})();
`;
