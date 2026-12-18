// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the files a chunk's pack may write,
 * held to the plan before a byte of it reaches the build.
 *
 * A shard's output is untrusted (`docs/dev/stage-pipeline.md`, section 8).
 * A pack names its files by path, so the coordinator does not take the
 * names on trust: every path must be one the plan derives for the chunk's
 * own pages, the way the render derives it (`render-chunk.ts`):
 *
 * - page 1 of a page: its planned path's file (`builtPageOutputPath`);
 * - follow-up page `n` of a paginated overview, in order from 2: the file
 *   of `pagedPath(path, n)`, and never the file of another published page;
 * - a file no page owns: a page script, `_assets/page-script.<16 hex>.js`,
 *   named by a page of the chunk. Its name is the hash of its bytes, which
 *   the coordinator checks with the bytes in hand ({@link pageScriptNameFits}).
 *
 * So a pack cannot write another chunk's page, a site-level file (the
 * redirects, robots.txt, the manifests), or a file the build keeps for
 * itself. A page's entries must name the same files, since the site files
 * and the next Stage go by them. The content type a file is served with is
 * the one the render gives it.
 *
 * What a pack cannot be held to is what its own pages show: the shard
 * renders them. That is the boundary: a shard spoils at most its own
 * chunk's pages.
 */

import { pagedPath } from "@caelo-cms/shared";
import { BUILD_INTERNAL_FILES } from "../asset-references.js";
import { builtPageOutputPath, pageOutputPath } from "../generate.js";
import { pageScriptPath } from "../page-scripts-pass.js";
import type { PackIndex } from "./formats.js";

/** A follow-up page beyond this many is refused: 10,000 pages of one overview. */
export const MAX_FILES_PER_PAGE = 10_001;

/** The page scripts one chunk may carry. */
export const MAX_SHARED_FILES = 1_000;

/** What a page script's path looks like (`pageScriptPath`). */
const PAGE_SCRIPT_PATH = /^_assets\/page-script\.[0-9a-f]{16}\.js$/;

/** The content type the render gives a page file without an extension. */
const HTML_TYPE = "text/html; charset=utf-8";

/** One page as the plan put it into the chunk. */
export interface PlannedPackPage {
  readonly pageId: string;
  /** `pages.current_path`. */
  readonly currentPath: string;
}

/** What the plan says about every chunk's files. */
export interface PackPathRules {
  readonly pageUrlStyle: "directory" | "no-extension";
  readonly notFoundPageId: string | null;
  /**
   * Whether `path` is the file of page 1 of a published page of the site:
   * a follow-up page never takes one of them over.
   */
  readonly isPageFile: (path: string) => boolean;
}

/** The file a page's `k`-th file (0: page 1) must be. */
export function plannedFileOf(page: PlannedPackPage, k: number, rules: PackPathRules): string {
  return k === 0
    ? builtPageOutputPath(
        { pageId: page.pageId, currentPath: page.currentPath },
        rules.notFoundPageId,
        rules.pageUrlStyle,
      )
    : pageOutputPath(pagedPath(page.currentPath, k + 1), rules.pageUrlStyle);
}

/** The content type the render gives a page file at `path`. */
function pageFileType(path: string, rules: PackPathRules): string | undefined {
  return rules.pageUrlStyle === "no-extension" && !path.endsWith(".html") ? HTML_TYPE : undefined;
}

const MAX_ISSUES = 5;

/**
 * Where a chunk's pack writes outside what the plan gives its pages, in
 * words; empty when every file is one the plan derives.
 *
 * @param planned - the chunk's pages as the plan put them in, by id. The
 *   caller has checked that the pack holds exactly these pages.
 */
export function packPathIssues(
  index: PackIndex,
  planned: ReadonlyMap<string, PlannedPackPage>,
  rules: PackPathRules,
): string[] {
  const issues: string[] = [];
  const issue = (text: string): boolean => {
    issues.push(text);
    return issues.length >= MAX_ISSUES;
  };
  const seen = new Set<string>();
  const scripts = new Set<string>();
  for (const page of index.pages) {
    const plan = planned.get(page.pageId);
    if (plan === undefined) {
      if (issue(`page ${page.pageId} is not one of the chunk's pages`)) return issues;
      continue;
    }
    if (page.files.length === 0 || page.files.length > MAX_FILES_PER_PAGE) {
      if (issue(`page ${plan.currentPath} has ${page.files.length} files`)) return issues;
      continue;
    }
    for (const [k, file] of page.files.entries()) {
      const expected = plannedFileOf(plan, k, rules);
      if (file.path !== expected) {
        if (
          issue(`page ${plan.currentPath} writes ${file.path} where its file ${expected} belongs`)
        )
          return issues;
        continue;
      }
      if (BUILD_INTERNAL_FILES.has(file.path)) {
        if (issue(`page ${plan.currentPath} writes the build's own ${file.path}`)) return issues;
        continue;
      }
      if (k > 0 && rules.isPageFile(file.path)) {
        if (
          issue(`follow-up page ${k + 1} of ${plan.currentPath} writes another page's ${file.path}`)
        )
          return issues;
        continue;
      }
      if (file.contentType !== pageFileType(file.path, rules)) {
        if (issue(`${file.path} names the content type ${String(file.contentType)}`)) return issues;
        continue;
      }
      if (seen.has(file.path)) {
        if (issue(`${file.path} is in the pack twice`)) return issues;
        continue;
      }
      seen.add(file.path);
    }
    const entries = page.entries as {
      readonly path?: unknown;
      readonly outputPath?: unknown;
      readonly followUps?: unknown;
      readonly scripts?: unknown;
    };
    const followUps = page.files.slice(1).map((f) => f.path);
    const named = Array.isArray(entries.followUps) ? entries.followUps : [];
    if (
      entries.path !== plan.currentPath ||
      entries.outputPath !== page.files[0]?.path ||
      named.length !== followUps.length ||
      named.some((p, i) => p !== followUps[i])
    ) {
      if (issue(`the entries of page ${plan.currentPath} name other files than the page writes`))
        return issues;
    }
    if (Array.isArray(entries.scripts)) {
      for (const s of entries.scripts) if (typeof s === "string") scripts.add(s);
    }
  }
  if (index.shared.length > MAX_SHARED_FILES) {
    issue(`the pack carries ${index.shared.length} page scripts`);
    return issues;
  }
  for (const file of index.shared) {
    if (!PAGE_SCRIPT_PATH.test(file.path) || file.contentType !== undefined) {
      if (issue(`${file.path} is no page script`)) return issues;
      continue;
    }
    if (!scripts.has(file.path)) {
      if (issue(`${file.path} is named by no page of the chunk`)) return issues;
      continue;
    }
    if (seen.has(file.path)) {
      if (issue(`${file.path} is in the pack twice`)) return issues;
      continue;
    }
    seen.add(file.path);
  }
  return issues;
}

/**
 * Whether a page script's bytes are the ones its name was made of
 * (`pageScriptPath`): text in UTF-8 whose hash the name carries. Two
 * scripts of one name then have the same bytes.
 */
export function pageScriptNameFits(path: string, bytes: Uint8Array): boolean {
  const text = Buffer.from(bytes).toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) && pageScriptPath(text) === path;
}
