// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #727 — the check registry: every check the quality audit of a
 * Stage runs, Lighthouse included.
 *
 * Two kinds of entries:
 * - `findings`: a `QualityCheck` (check.ts). Cheap; runs on EVERY Stage
 *   (SEO-only Stages too) against ALL pages of the staged build.
 * - `lighthouse`: the browser audit. It keeps its own rules unchanged —
 *   the Stage classification decides whether it runs (classify.ts), it
 *   covers the homepage plus up to five changed pages, and its scores go
 *   through the per-category ratchet (ratchet.ts).
 *
 * `source` records who contributed an entry. Core registers Lighthouse and
 * its own findings checks, `structure` (#820: repeated free markup that
 * should be a module), `links` (#849: broken internal links, missing
 * assets, redirect chains and loops, orphan pages) and `references` (#724:
 * stored links to deleted, language-less or unpublished pages),
 * `security-headers` (#1454: what the build's CSP cannot allow),
 * `render` (#1604: content the staged build could not render),
 * `structured-data` (#1753: the integrity of each page's JSON-LD graph),
 * `plugin-module-contract` (epic #1893: copies of a plugin's module
 * templates the running plugin version no longer fits) and the rendered
 * check `layout` (text cut off in its box, a page wider than the screen,
 * measured in the audit browser) — maintainer decision:
 * core topics like Lighthouse, not plugin add-ons. The rule about pages without a meta description
 * is enforced before the build by `deploy.trigger` (#730,
 * deploy/missing-seo.ts), so a staged build can never contain such a page.
 * Plugins add further findings checks (#727, the `checks` composition
 * point) with `{ kind: "plugin", slug }` through the same `register`.
 */

import type { AuditJob } from "../lighthouse-protocol.js";
import { type AuditJobResult, runAuditJob } from "../lighthouse-runner.js";
import type { QualityCheck, RenderedCheck } from "./check.js";
import { checkIdSchema } from "./findings.js";
import { createLayoutCheck, LAYOUT_CHECK_ID } from "./layout.js";
import { createLinksCheck, type LinkSources } from "./links.js";
import {
  createPluginModuleContractCheck,
  type ModuleContractSources,
} from "./plugin-module-contract.js";
import { createReferencesCheck, type ReferenceSources } from "./references.js";
import { createRenderCheck, type RenderSources } from "./render.js";
import { createSecurityHeadersCheck } from "./security-headers.js";
import { createStructureCheck, type StructureSources } from "./structure.js";
import { createStructuredDataCheck } from "./structured-data.js";

/** Who contributed a check. */
export type CheckSource =
  | { readonly kind: "core" }
  | { readonly kind: "plugin"; readonly slug: string };

/** The Lighthouse runner: one job (pages + runs) in, measurements out. */
export type LighthouseRunner = (job: AuditJob) => Promise<AuditJobResult>;

/** The reserved id of the Lighthouse entry. */
export const LIGHTHOUSE_CHECK_ID = "lighthouse";

/**
 * Core's rendered checks: they measure only on Lighthouse's pages, so an
 * open problem of theirs makes the next Stage run Lighthouse again
 * (ops/quality/lifecycle.ts), as a Lighthouse problem does.
 */
export const RENDERED_CHECK_IDS: readonly string[] = [LAYOUT_CHECK_ID];

export type RegisteredCheck =
  | {
      readonly kind: "findings";
      readonly id: string;
      readonly title: string;
      readonly scope: QualityCheck["scope"];
      readonly source: CheckSource;
      readonly check: QualityCheck;
    }
  | {
      readonly kind: "rendered";
      readonly id: string;
      readonly title: string;
      readonly scope: "rendered";
      readonly source: CheckSource;
      readonly check: RenderedCheck;
    }
  | {
      readonly kind: "lighthouse";
      readonly id: typeof LIGHTHOUSE_CHECK_ID;
      readonly title: string;
      readonly scope: "page";
      readonly source: CheckSource;
      readonly run: LighthouseRunner;
    };

const CORE: CheckSource = { kind: "core" };

/** The ordered set of checks one audit runs. */
export class CheckRegistry {
  readonly #entries = new Map<string, RegisteredCheck>();

  /**
   * Add a findings check. Throws on an invalid or duplicate id — a check
   * that silently shadows another would hide its findings.
   */
  register(check: QualityCheck, source: CheckSource): void {
    this.#claimId(check.id);
    this.#entries.set(check.id, {
      kind: "findings",
      id: check.id,
      title: check.title,
      scope: check.scope,
      source,
      check,
    });
  }

  /**
   * Add a rendered check (check.ts `RenderedCheck`): it runs after
   * Lighthouse, on the pages the audit browser measured. Throws like
   * `register`.
   */
  registerRendered(check: RenderedCheck, source: CheckSource): void {
    this.#claimId(check.id);
    this.#entries.set(check.id, {
      kind: "rendered",
      id: check.id,
      title: check.title,
      scope: "rendered",
      source,
      check,
    });
  }

  #claimId(id: string): void {
    const parsed = checkIdSchema.safeParse(id);
    if (!parsed.success) {
      throw new Error(
        `quality check id '${id}' is invalid: ${parsed.error.issues[0]?.message ?? "bad id"}`,
      );
    }
    if (id === LIGHTHOUSE_CHECK_ID || this.#entries.has(id)) {
      throw new Error(`quality check id '${id}' is already registered`);
    }
  }

  /** Set the Lighthouse entry (core only; there is exactly one). */
  registerLighthouse(run: LighthouseRunner): void {
    if (this.#entries.has(LIGHTHOUSE_CHECK_ID)) {
      throw new Error("the Lighthouse check is already registered");
    }
    this.#entries.set(LIGHTHOUSE_CHECK_ID, {
      kind: "lighthouse",
      id: LIGHTHOUSE_CHECK_ID,
      title: "Lighthouse",
      scope: "page",
      source: CORE,
      run,
    });
  }

  /** Every entry, in registration order. */
  list(): readonly RegisteredCheck[] {
    return [...this.#entries.values()];
  }

  /** The findings checks only (what runs on every Stage). */
  findingChecks(): readonly Extract<RegisteredCheck, { kind: "findings" }>[] {
    return this.list().filter((e) => e.kind === "findings");
  }

  /** The rendered checks (what runs after Lighthouse, on its pages). */
  renderedChecks(): readonly Extract<RegisteredCheck, { kind: "rendered" }>[] {
    return this.list().filter((e) => e.kind === "rendered");
  }

  /** The Lighthouse entry, or null when this registry has none. */
  lighthouse(): Extract<RegisteredCheck, { kind: "lighthouse" }> | null {
    const e = this.#entries.get(LIGHTHOUSE_CHECK_ID);
    return e?.kind === "lighthouse" ? e : null;
  }
}

/**
 * The checks core ships: Lighthouse, the `structure`, `links`,
 * `references`, `security-headers`, `render` and `structured-data`
 * findings checks, and the rendered `layout` check.
 *
 * @param options.structure - where the structure check reads module
 *   templates and layouts, and the layout check the modules' names
 *   (required: a core check that silently did not run would read as "no
 *   findings").
 * @param options.links - where the link check reads modules, layouts,
 *   redirects and the site's own URLs (required, same reason).
 * @param options.references - where the reference-integrity check (#724
 *   rollout F) reads the stored-link issues (required, same reason).
 * @param options.render - what the audited run recorded of the content its
 *   build could not render (#1604; required, same reason).
 */
export function createCoreCheckRegistry(options: {
  readonly lighthouse?: LighthouseRunner;
  readonly structure: StructureSources;
  readonly links: LinkSources;
  readonly references: ReferenceSources;
  readonly render: RenderSources;
  /** Epic #1893 — copies of plugin module templates made from an older plugin version. */
  readonly moduleContract: ModuleContractSources;
}): CheckRegistry {
  const registry = new CheckRegistry();
  registry.registerLighthouse(options.lighthouse ?? runAuditJob);
  registry.register(createStructureCheck(options.structure), CORE);
  registry.register(createLinksCheck(options.links), CORE);
  registry.register(createReferencesCheck(options.references), CORE);
  registry.register(createSecurityHeadersCheck(), CORE);
  registry.register(createRenderCheck(options.render), CORE);
  registry.register(createStructuredDataCheck(), CORE);
  registry.register(createPluginModuleContractCheck(options.moduleContract), CORE);
  registry.registerRendered(createLayoutCheck(options.structure), CORE);
  return registry;
}
