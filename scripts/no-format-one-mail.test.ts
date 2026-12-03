// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 (#1896) — the format-1 mail world is gone, and this static scan
 * keeps it gone. A plugin mails only through its declared `mails`
 * (docs/dev/mail.md); there is no public mail outbox the admin drains, no
 * `mailTemplates` to queue into it, no free-form send and no unsubscribe
 * link a plugin builds itself, no staging inbox a Stage clears, and the
 * format-1 double opt-in that looked a confirmation up by its raw token is
 * gone with it.
 *
 * Every source under `apps/`, `packages/` and `scripts/` is read; the
 * migrations are not (the `mail_outbox` table is dropped by a contract
 * migration, and the history of a migration never changes). A match fails
 * unless {@link ALLOWED} names the file and the term with the reason it
 * may stay; an entry that no longer matches fails too, so the list stays
 * the truth.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");

/** The removed names, as code would spell them again. */
const TERMS: Readonly<Record<string, RegExp>> = {
  mail_outbox: /\bmail_outbox\b/,
  "email/outbox": /email\/outbox/,
  "core:mail-outbox": /core:mail-outbox/,
  mailTemplates: /\bmailTemplates\b/,
  "email.queue": /email\.queue\b/,
  unsubscribeLink: /\bunsubscribeLink\b/,
  "staging-inbox": /staging-inbox/,
  confirm_token: /\bconfirm_token\b/,
};

/** `<file>` → the terms it may name, and why. */
const ALLOWED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "packages/plugin-sdk/src/index.ts": {
    mailTemplates: "the manifest's z.never refusal that names the next step",
  },
  "packages/admin-core/src/ops/plugins/manifest-changes.ts": {
    mailTemplates:
      "the Owner's label for an approved older manifest's field (a Record over the manifest's keys)",
  },
  "packages/plugin-sdk/src/mail-links.test.ts": {
    mailTemplates: "asserts the refusal",
  },
  "packages/plugin-host/src/sandbox-ai-email.test.ts": {
    "email.queue": "asserts the method never crosses the sandbox wire",
    unsubscribeLink: "asserts the method never crosses the sandbox wire",
  },
  "packages/admin-core/src/__tests__/legacy-history.integration.test.ts": {
    confirm_token: "seeds the format-1 rows the legacy step moves into the format-2 table",
  },
  "apps/api-gateway/src/newsletter-plugin.integration.test.ts": {
    confirm_token: "seeds the format-1 rows the legacy step moves into the format-2 table",
  },
  "packages/plugin-host/src/tables/tables-gateway.integration.test.ts": {
    confirm_token: "seeds the format-1 rows the legacy step moves into the format-2 table",
  },
  "packages/plugin-sdk/src/removed-storage-fields.test.ts": {
    mailTemplates: "tests that a stored manifest naming it is read as a removed declaration",
  },
  "scripts/no-format-one-mail.test.ts": {
    mail_outbox: "this guard",
    "email/outbox": "this guard",
    "core:mail-outbox": "this guard",
    mailTemplates: "this guard",
    "email.queue": "this guard",
    unsubscribeLink: "this guard",
    "staging-inbox": "this guard",
    confirm_token: "this guard",
  },
};

const ROOTS = ["apps", "packages", "scripts"];
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".svelte-kit",
  "coverage",
  "test-results",
  "playwright-report",
]);
const SKIP_PATHS = new Set(["packages/migrations/migrations"]);
const SOURCE_RE = /\.(ts|tsx|js|mjs|cjs|svelte|json|snap|sql)$/;

/** Every source file under `root`, repo-relative. */
function walk(root: string, out: string[]): void {
  for (const entry of readdirSync(join(REPO_ROOT, root), { withFileTypes: true })) {
    const path = `${root}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && !SKIP_PATHS.has(path)) walk(path, out);
    } else if (SOURCE_RE.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(path);
    }
  }
}

/** `file:term` for every removed name a source still holds. */
function findings(): string[] {
  const files: string[] = [];
  for (const root of ROOTS) walk(root, files);
  const out: string[] = [];
  for (const file of files) {
    const text = readFileSync(join(REPO_ROOT, file), "utf8");
    for (const [term, re] of Object.entries(TERMS)) {
      if (re.test(text)) out.push(`${relative(REPO_ROOT, join(REPO_ROOT, file))}:${term}`);
    }
  }
  return out.sort();
}

describe("the format-1 mail world stays gone (#1896)", () => {
  const found = findings();
  const allowed = Object.entries(ALLOWED).flatMap(([file, terms]) =>
    Object.keys(terms).map((term) => `${file}:${term}`),
  );

  it("no source names the outbox, mail templates, queue, unsubscribeLink, the staging inbox or confirm_token", () => {
    expect(found.filter((f) => !allowed.includes(f))).toEqual([]);
  });

  it("every allowed entry still matches (no stale entry)", () => {
    expect(allowed.filter((a) => !found.includes(a)).sort()).toEqual([]);
  });
});
