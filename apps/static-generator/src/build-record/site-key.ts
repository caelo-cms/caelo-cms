// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 steps B and E (#1878, #1881) — the site key: one digest over
 * every input that reaches every page.
 *
 * Some inputs are part of every page's bytes: the theme's tokens and assets,
 * the resolved fonts, the settings every page renders (base URL, language,
 * name, title template, Organization JSON-LD, feed link), the target's URL
 * style, the plugins' client files and build data, and how Caelo renders at
 * all (the render epoch). A change of any of them builds every page again,
 * so the build takes a digest of each part and the record keeps them: the
 * next Stage compares, and names the parts that moved when it builds
 * everything. Recording them per page would only make every page's record
 * longer with the same keys.
 */

import { createHash } from "node:crypto";
import { CAELO_VERSION } from "@caelo-cms/shared";
import { renderCodeIdentity } from "./code-identity.js";
import { stableJson } from "./faces.js";

/**
 * The render epoch: a release that changes the bytes Caelo renders for the
 * same content bumps it, and the next Stage builds every page again. A
 * release that leaves it alone keeps every page the record says is
 * unchanged. `render-epoch.integration.test.ts` (admin-core) builds a golden site and fails when its
 * bytes change while this stays the same.
 *
 * 2: #1929 — a plugin's build data escapes `'`, backtick, `$` and `/` too,
 * and the plugin scripts and data go at the layout's own body end, left out
 * where a part of the page leaves markup open there.
 */
export const RENDER_EPOCH = 2;

/** The parts of the site key (`plan.ts` names them when one moved). */
export interface SiteKeyInputs {
  readonly target: unknown;
  readonly settings: unknown;
  readonly theme: unknown;
  readonly plugins: unknown;
  readonly media: unknown;
}

/** The site key and its parts' digests. */
export interface SiteKey {
  readonly key: string;
  readonly parts: Readonly<Record<string, string>>;
}

function digest(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("base64url").slice(0, 24);
}

/**
 * The site key of a build's inputs. Review of #1927 — with the render
 * epoch it carries Caelo's release and the digest of the code that renders
 * ({@link renderCodeIdentity}), so no update keeps a page an older Caelo
 * rendered, whether or not someone raised the epoch.
 */
export function siteKeyOf(
  inputs: SiteKeyInputs,
  code: { readonly release: string; readonly identity: string } = {
    release: CAELO_VERSION,
    identity: renderCodeIdentity(),
  },
): SiteKey {
  const parts: Record<string, string> = {
    epoch: String(RENDER_EPOCH),
    release: code.release,
    code: code.identity,
    target: digest(inputs.target),
    settings: digest(inputs.settings),
    theme: digest(inputs.theme),
    plugins: digest(inputs.plugins),
    media: digest(inputs.media),
  };
  return { key: digest(parts), parts };
}
