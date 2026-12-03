// SPDX-License-Identifier: MPL-2.0

/**
 * The browser side of the ratings plugin: the vote buttons (epic #1893).
 *
 * The page's rating summary is page data: the module copied from the
 * plugin's template shows it through the `rating_summary` source, and the
 * plugin-data tick refreshes it between releases after the votes are
 * recounted. Nothing here reads or builds a rating (crawlers read no JS
 * output). This file only posts a vote and shows or hides the module's own
 * elements; every visible word is the module's (its fields).
 *
 * The contract, in full (see {@link RATINGS_CONTRACT}):
 *
 *   [data-rating-vote][data-page-id="{{page.id}}"]   the vote control
 *     button[data-rating-score="1".."5"]  one button per score
 *     [data-rating-status]                the live region of the outcome
 *       [data-rating-busy]                hidden; shown while the vote is
 *                                         sent (the proof-of-work takes
 *                                         seconds)
 *       [data-rating-sent]                hidden; shown after the vote
 *       [data-rating-error]               hidden; shown when sending failed
 *
 * The control is `hidden` in the markup and shown here, so a visitor
 * without JavaScript never meets buttons that do nothing. While a vote is
 * sent every score button is disabled and the control carries `aria-busy`;
 * the chosen button gets `aria-pressed="true"` once the vote was taken.
 *
 * It starts at DOMContentLoaded: a consent provider's runtime can load
 * after this one, and its decision header must be on the vote (it decides
 * whether the visitor id is sent along, docs/visitor-privacy.md).
 */

/** The attributes the module and the runtime agree on. */
export const RATINGS_CONTRACT = {
  section: "data-rating",
  vote: "data-rating-vote",
  score: "data-rating-score",
  status: "data-rating-status",
  busy: "data-rating-busy",
  sent: "data-rating-sent",
  error: "data-rating-error",
} as const;

/** How long the proof-of-work may take before the vote gives up with its error message. */
export const PROOF_TIME_LIMIT_MS = 60_000;

const C = RATINGS_CONTRACT;

/** Behaviour CSS only — the look is the module's. `hidden` must hide whatever `display` the site gives. */
export const RUNTIME_CSS = `[${C.vote}][hidden],[${C.busy}][hidden],[${C.sent}][hidden],[${C.error}][hidden]{display:none}`;

/** Sent as `runtime.js` (`clientFiles`, reviewed with the plugin, #1729). */
export const VOTE_RUNTIME_JS = `(function () {
  "use strict";
  if (document.querySelectorAll("[${C.vote}]").length === 0) return;

  var PROOF_TIME_LIMIT_MS = ${PROOF_TIME_LIMIT_MS};
  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function warn(msg) {
    if (typeof console !== "undefined" && console.warn) console.warn("[caelo-ratings] " + msg);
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

  // The gateway's proof-of-work, bound to ratings.submit (#1332). 204 =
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
        .digest("SHA-256", enc.encode(challenge + "|ratings.submit|" + nonce))
        .then(function (d) {
          return hex(d).slice(0, target.length) <= target
            ? { challenge: challenge, nonce: nonce }
            : next();
        });
    }
    return next();
  }

  function mount(control) {
    var pageId = control.getAttribute("data-page-id") || "";
    var buttons = control.querySelectorAll("button[${C.score}]");
    var status = control.querySelector("[${C.status}]");
    var busy = status ? status.querySelector("[${C.busy}]") : null;
    var sent = status ? status.querySelector("[${C.sent}]") : null;
    var failed = status ? status.querySelector("[${C.error}]") : null;
    var missing = [];
    if (!UUID.test(pageId)) missing.push('data-page-id="{{page.id}}" on [${C.vote}]');
    for (var s = 1; s <= 5; s += 1) {
      if (!control.querySelector('button[${C.score}="' + s + '"]')) missing.push('button[${C.score}="' + s + '"]');
    }
    if (!status) missing.push("[${C.status}]");
    if (!busy) missing.push("[${C.busy}] inside [${C.status}]");
    if (!sent) missing.push("[${C.sent}] inside [${C.status}]");
    if (!failed) missing.push("[${C.error}] inside [${C.status}]");
    if (missing.length > 0) {
      warn("the rating control lacks " + missing.join(", ") + "; visitors cannot rate");
      return;
    }
    if (!status.getAttribute("role")) status.setAttribute("role", "status");
    if (!status.getAttribute("aria-live")) status.setAttribute("aria-live", "polite");
    announce(null);
    control.hidden = false;

    function announce(state) {
      if (state) status.setAttribute("data-state", state);
      else status.removeAttribute("data-state");
      busy.hidden = state !== "busy";
      sent.hidden = state !== "sent";
      failed.hidden = state !== "error";
    }

    function setBusy(on) {
      for (var i = 0; i < buttons.length; i += 1) buttons[i].disabled = on;
      if (on) control.setAttribute("aria-busy", "true");
      else control.removeAttribute("aria-busy");
    }

    function vote(button) {
      var score = Number(button.getAttribute("${C.score}"));
      if (!(score >= 1 && score <= 5 && Math.floor(score) === score)) return;
      setBusy(true);
      announce("busy");
      var body = { pageId: pageId, score: score };
      proof()
        .then(function (p) {
          if (p) body._caelo_captcha = p;
          return fetch("/api/plugin/ratings/submit", {
            method: "POST",
            headers: headers(true),
            credentials: "same-origin",
            body: JSON.stringify(body),
          });
        })
        .then(function (res) { return res.json(); })
        .then(function (json) {
          if (!json.ok) throw new Error((json.error && json.error.kind) || "refused");
          for (var i = 0; i < buttons.length; i += 1) {
            buttons[i].setAttribute("aria-pressed", buttons[i] === button ? "true" : "false");
          }
          announce("sent");
        })
        .catch(function (e) {
          warn("the rating was not sent: " + e);
          announce("error");
        })
        .then(function () { setBusy(false); });
    }

    for (var i = 0; i < buttons.length; i += 1) {
      (function (button) {
        button.addEventListener("click", function () {
          if (!button.disabled) vote(button);
        });
      })(buttons[i]);
    }
  }

  var started = false;
  function start() {
    if (started) return;
    started = true;
    document.querySelectorAll("[${C.vote}]").forEach(mount);
  }
  if (document.readyState === "complete") {
    start();
  } else {
    document.addEventListener("DOMContentLoaded", start);
    window.addEventListener("load", start);
  }
})();
`;
