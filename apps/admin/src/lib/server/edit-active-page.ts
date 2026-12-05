// SPDX-License-Identifier: MPL-2.0

/**
 * #1268 — which page Live Edit opens, without reading the site. The logic
 * lives in admin-core (`editor/active-page.ts`) since #1853: the editor's
 * composed first-paint read (`editor.read_open`) runs it inside its one
 * transaction.
 */

export {
  activePageScope,
  branchPageScope,
  type EditPage,
  pickScopedPage,
  toEditPage,
} from "@caelo-cms/admin-core";
