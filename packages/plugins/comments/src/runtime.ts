// SPDX-License-Identifier: MPL-2.0

/**
 * The browser side of the comments plugin: the comment form (#1511,
 * epic #1893).
 *
 * ## Who owns what
 *
 * The approved comments are page data: the module copied from the
 * plugin's template shows them through the `approved_comments` source, the
 * build renders them into the page and the plugin-data tick refreshes them
 * between releases. Nothing here reads or builds a comment (crawlers read
 * no JS output). This file only drives the form the module carries; every
 * visible word is the module's own (its fields).
 *
 * The contract, in full (see {@link COMMENTS_CONTRACT}):
 *
 *   form[data-comment-form][data-page-id="{{page.id}}"]   the form
 *     [name="authorName"]           the name field
 *     [name="content"]              the comment field
 *     [type="submit"]               the button
 *     [data-comment-status]         the live region the outcome is
 *                                   announced in; the runtime makes it
 *                                   `role="status"` if the module did not
 *       [data-comment-busy]         hidden; shown while the comment is
 *                                   sent (the proof-of-work takes seconds)
 *       [data-comment-sent]         hidden; shown after a comment was sent
 *       [data-comment-error]        hidden; shown when sending failed
 *
 * The messages are elements, not attribute values: a module value with a
 * quote in it would break out of an attribute.
 *
 * The honeypot is the runtime's: it adds the field when the form has none,
 * and `runtime.css` keeps it off-screen. The proof-of-work for `submit` is
 * solved here too (`<challenge>|comments.submit|<nonce>`, the gateway's
 * `powPreimage`). While it runs the form is busy (#1864): the button is
 * disabled, the form carries `aria-busy`, and the status carries
 * `data-state="busy"` with its busy message shown. A proof that takes
 * longer than {@link PROOF_TIME_LIMIT_MS} stops with the error message.
 *
 * ## When it starts
 *
 * At DOMContentLoaded, not when the file runs. Assets load in plugin-slug
 * order, so a consent provider's runtime can come after this one, and a
 * call before it would go out without the visitor's decision.
 *
 * A missing piece of the contract is reported to the console, naming what
 * was expected: a form that quietly does nothing is the worst outcome (the
 * plugin's write hints say the same to the AI). Pages without a comment
 * form stop at the first line of work: this file loads on every page.
 */

import { HONEYPOT_FIELD_NAME } from "@caelo-cms/plugin-component-kit";

/** The attributes and names the module and the runtime agree on. */
export const COMMENTS_CONTRACT = {
  section: "data-comments",
  form: "data-comment-form",
  status: "data-comment-status",
  busy: "data-comment-busy",
  sent: "data-comment-sent",
  error: "data-comment-error",
  authorField: "authorName",
  contentField: "content",
} as const;

/** The longest name `submit` accepts (the form gets it as `maxlength`). */
export const MAX_AUTHOR_LENGTH = 80;
/** The longest comment `submit` accepts. */
export const MAX_CONTENT_LENGTH = 4000;
/** How long the proof-of-work may take before the form gives up with its error message. */
export const PROOF_TIME_LIMIT_MS = 60_000;

/**
 * Behaviour CSS only — the look is the module's. The honeypot must stay
 * out of sight and out of the tab order, and `hidden` must hide the form
 * and the messages even when the site styles them with a `display` of
 * their own.
 */
export const RUNTIME_CSS =
  `form[data-comment-form] input[name="${HONEYPOT_FIELD_NAME}"]{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden;opacity:0}` +
  "form[data-comment-form][hidden],[data-comment-busy][hidden]," +
  "[data-comment-sent][hidden],[data-comment-error][hidden]{display:none}";

const C = COMMENTS_CONTRACT;

/** Sent as `runtime.js` (`clientFiles`, reviewed with the plugin, #1729). */
export const FORM_RUNTIME_JS = `(function () {
  "use strict";
  if (document.querySelectorAll("form[${C.form}]").length === 0) return;

  var HONEYPOT = ${JSON.stringify(HONEYPOT_FIELD_NAME)};
  var MAX_AUTHOR = ${MAX_AUTHOR_LENGTH};
  var MAX_CONTENT = ${MAX_CONTENT_LENGTH};
  var PROOF_TIME_LIMIT_MS = ${PROOF_TIME_LIMIT_MS};
  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function warn(msg) {
    if (typeof console !== "undefined" && console.warn) console.warn("[caelo-comments] " + msg);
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

  // The gateway's proof-of-work, bound to comments.submit (#1332). 204 =
  // the Owner turned the captcha off: no proof.
  function proof() {
    return fetch("/api/captcha/challenge", { credentials: "same-origin", headers: headers(false) })
      .then(function (res) {
        if (res.status === 204) return null;
        if (!res.ok) throw new Error("captcha challenge " + res.status);
        return res.json().then(function (env) {
          if (!env.ok || !env.data) throw new Error("captcha challenge malformed");
          return solve(env.data.challenge, env.data.target);
        });
      });
  }

  function solve(challenge, target) {
    var enc = new TextEncoder();
    var started = Date.now();
    var n = 0;
    function next() {
      if (Date.now() - started > PROOF_TIME_LIMIT_MS) {
        throw new Error("the proof-of-work took longer than " + PROOF_TIME_LIMIT_MS / 1000 + " seconds");
      }
      var nonce = n.toString(16);
      n += 1;
      return crypto.subtle
        .digest("SHA-256", enc.encode(challenge + "|comments.submit|" + nonce))
        .then(function (d) {
          // The gateway's meetsPowTarget: the first digits at most the target.
          return hex(d).slice(0, target.length) <= target
            ? { challenge: challenge, nonce: nonce }
            : next();
        });
    }
    return next();
  }

  function mount(form) {
    var pageId = form.getAttribute("data-page-id") || "";
    var author = form.querySelector('[name="${C.authorField}"]');
    var content = form.querySelector('[name="${C.contentField}"]');
    var submit = form.querySelector('[type="submit"]');
    var status = form.querySelector("[${C.status}]");
    var busy = status ? status.querySelector("[${C.busy}]") : null;
    var sent = status ? status.querySelector("[${C.sent}]") : null;
    var failed = status ? status.querySelector("[${C.error}]") : null;
    var missing = [];
    if (!UUID.test(pageId)) missing.push('data-page-id="{{page.id}}" on the form');
    if (!author) missing.push('[name="${C.authorField}"]');
    if (!content) missing.push('[name="${C.contentField}"]');
    if (!submit) missing.push('[type="submit"]');
    if (!status) missing.push("[${C.status}]");
    if (!busy) missing.push("[${C.busy}] inside [${C.status}]");
    if (!sent) missing.push("[${C.sent}] inside [${C.status}]");
    if (!failed) missing.push("[${C.error}] inside [${C.status}]");
    // Never let the browser send the form itself: it would put the comment
    // in the page's address and reach no one.
    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      if (missing.length > 0) {
        warn("the comment form cannot send: it lacks " + missing.join(", "));
        return;
      }
      if (submit.disabled) return;
      if (typeof form.reportValidity === "function" && !form.reportValidity()) return;
      send();
    });
    if (missing.length > 0) {
      warn("the comment form lacks " + missing.join(", ") + "; visitors cannot send comments");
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
    if (!(author.maxLength > 0 && author.maxLength <= MAX_AUTHOR)) author.maxLength = MAX_AUTHOR;
    if (!(content.maxLength > 0 && content.maxLength <= MAX_CONTENT)) content.maxLength = MAX_CONTENT;
    announce(null);
    form.hidden = false;

    // Only the hidden flags change: the messages are the module's own
    // elements, in the site's words, and the live region announces the one
    // that appears.
    function announce(state) {
      if (state) status.setAttribute("data-state", state);
      else status.removeAttribute("data-state");
      busy.hidden = state !== "busy";
      sent.hidden = state !== "sent";
      failed.hidden = state !== "error";
    }

    function send() {
      submit.disabled = true;
      form.setAttribute("aria-busy", "true");
      announce("busy");
      var trapField = form.querySelector('[name="' + HONEYPOT + '"]');
      var body = {
        pageId: pageId,
        authorName: author.value,
        content: content.value,
      };
      body[HONEYPOT] = trapField ? trapField.value : "";
      proof()
        .then(function (p) {
          if (p) body._caelo_captcha = p;
          return fetch("/api/plugin/comments/submit", {
            method: "POST",
            headers: headers(true),
            credentials: "same-origin",
            body: JSON.stringify(body),
          });
        })
        .then(function (res) { return res.json(); })
        .then(function (json) {
          if (!json.ok) throw new Error((json.error && json.error.kind) || "refused");
          announce("sent");
          form.reset();
        })
        .catch(function (e) {
          warn("the comment was not sent: " + e);
          announce("error");
        })
        .then(function () {
          submit.disabled = false;
          form.removeAttribute("aria-busy");
        });
    }
  }

  var started = false;
  function start() {
    if (started) return;
    started = true;
    document.querySelectorAll("form[${C.form}]").forEach(mount);
  }
  if (document.readyState === "complete") {
    start();
  } else {
    document.addEventListener("DOMContentLoaded", start);
    window.addEventListener("load", start);
  }
})();
`;
