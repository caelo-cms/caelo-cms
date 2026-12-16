// SPDX-License-Identifier: MPL-2.0

import { withFieldMarkupGuard } from "./_markup-guard.js";
import { listingGroupsByPage } from "./_page-listing-guard.js";
import { withPluginModuleHints } from "./_plugin-write-hints.js";
import { placementTargets } from "./_repeated-value-guard.js";
import { activatePluginTool } from "./activate-plugin.js";
import { addModuleTool } from "./add-module.js";
import { autofillPageSeoManyTool } from "./autofill-page-seo.js";
import { bootstrapSiteScaffoldTool } from "./bootstrap-site-scaffold.js";
import { bugReportTool } from "./bug-report.js";
import { buildPageTool, buildPageValues } from "./build-page.js";
import { bulkCreateRedirectsTool } from "./bulk-create-redirects.js";
import { bulkDeleteRedirectsTool } from "./bulk-delete-redirects.js";
import { bulkOptimizeSeoTool } from "./bulk-optimize-seo.js";
import {
  deletePagesManyTool,
  updateModulesManyTool,
  updatePagesManyTool,
} from "./bulk-pages-modules.js";
import {
  getCaeloAutoUpdateStatusTool,
  getCaeloUpdateAgentTool,
  getCaeloUpdatePolicyTool,
  getCaeloUpdateTool,
  listCaeloUpdatesTool,
} from "./caelo-updates.js";
import { cancelProposalTool } from "./cancel-proposal.js";
import { checkEmailDomainTool } from "./check-email-domain.js";
import { checkLinksTool } from "./check-links.js";
import {
  getPageSeoTool,
  listImportRunsTool,
  listMediaUsagesTool,
  listSkillPinDefaultsTool,
  listStaleSeoPagesTool,
  logImportEventsTool,
  refreshPagePathTool,
  setSkillPinDefaultsTool,
} from "./content-maintenance-tools.js";
import { createContentInstancesTool } from "./create-content-instances.js";
import { createLayoutTool } from "./create-layout.js";
import { createTemplateTool } from "./create-template.js";
import {
  getDataImportTool,
  importKindTools,
  listDataImportsTool,
  requestDataUploadTool,
  undoDataImportTool,
} from "./data-import-tools.js";
import { deleteContentInstancesTool } from "./delete-content-instances.js";
import { deleteMediaManyTool } from "./delete-media-many.js";
import { deleteModulesManyTool } from "./delete-modules-many.js";
import { deployStagingTool } from "./deploy-staging.js";
import {
  listDesignDraftsTool,
  presentDesignVariantsTool,
  saveDesignDraftTool,
  selectDesignDraftTool,
} from "./design-draft-tools.js";
import { ToolRegistry } from "./dispatch.js";
import { verifyDnsRecordsTool, verifyDomainsTool } from "./dns-verification.js";
import { stageChangesTool, startIsolatedBranchTool, undoThisChatTool } from "./draft-tools.js";
import { duplicatePageTool } from "./duplicate-page.js";
import { duplicateThemeTool } from "./duplicate-theme.js";
import { editContentTool } from "./edit-content.js";
import { editImageTool } from "./edit-image.js";
import { exportThemeTool } from "./export-theme.js";
import { findMediaTool } from "./find-media.js";
import { findRedirectsTool } from "./find-redirects.js";
import {
  acquireFontTool,
  findFontsTool,
  inspectFontTool,
  listFontVariantsTool,
  previewTypographyTool,
} from "./fonts.js";
import { forkPlacementContentTool } from "./fork-placement-content.js";
import { generateImageTool } from "./generate-image.js";
import { getCaeloVersionTool } from "./get-caelo-version.js";
import { getContentInstanceTool } from "./get-content-instance.js";
import { getImageCapabilitiesTool } from "./get-image-capabilities.js";
import { getImportPageTool } from "./get-import-page.js";
import { getImportPageScreenshotTool } from "./get-import-page-screenshot.js";
import { getPageLogTool } from "./get-page-log.js";
import { getPluginDraftRowsTool } from "./get-plugin-draft-rows.js";
import { getThemeTool } from "./get-theme.js";
import { grepContentTool } from "./grep-content.js";
import {
  getModuleImpactTool,
  getSnapshotTool,
  listSnapshotsTool,
  listUnpublishedChangesTool,
} from "./history-tools.js";
import { importMediaFromUrlsTool } from "./import-media-from-urls.js";
import {
  acceptImportPagesTool,
  cleanupImportRunTool,
  resolveImportLinksTool,
} from "./import-run-actions.js";
import { addImportPageNotesTool, getImportRunReportTool } from "./import-run-report.js";
import { importThemeTool } from "./import-theme.js";
import { insertModuleTemplateTool } from "./insert-module-template.js";
import { inspectBuiltPageTool } from "./inspect-built-page.js";
import { inspectDesignDraftTool } from "./inspect-design-draft.js";
import { inspectExternalPageTool } from "./inspect-external-page.js";
import { inspectPageRenderTool } from "./inspect-page-render.js";
import { getLinkMigrationReportTool } from "./link-migration-tools.js";
import { listContentInstancesTool } from "./list-content-instances.js";
import { listImportPagesTool } from "./list-import-pages.js";
import { listLayoutsTool } from "./list-layouts.js";
import { listMissingMediaTool } from "./list-missing-media.js";
import { listModuleTemplatesTool } from "./list-module-templates.js";
import { listModulesTool } from "./list-modules.js";
import { listPageAssetsTool } from "./list-page-assets.js";
import { listPagesTool } from "./list-pages.js";
import { listPluginsTool } from "./list-plugins.js";
import { listTemplatesTool } from "./list-templates.js";
import { listThemeHistoryTool } from "./list-theme-history.js";
import { listThemesTool } from "./list-themes.js";
import {
  deleteListsManyTool,
  getListTool,
  listListsTool,
  patchListItemsManyTool,
  previewListSourceTool,
  promoteLocalListTool,
  upsertListsManyTool,
} from "./list-tools.js";
import {
  deleteListTypesManyTool,
  listListTypesTool,
  upsertListTypesManyTool,
} from "./list-type-tools.js";
import { loadSkillTool } from "./load-skill.js";
import { logPageEditTool } from "./log-page-edit.js";
import {
  getGatewayMailTool,
  getMailDesignTool,
  previewMailTool,
  proposeSetGatewayMailTool,
  sendTestMailTool,
  setMailFrameTool,
  setMailTemplatesManyTool,
} from "./mail-design.js";
import { mapExternalPageTypesTool } from "./map-external-page-types.js";
import { checkRunBudgetTool, setMigrationBudgetTool } from "./migration-budget.js";
import { moveModuleTool } from "./move-module.js";
import { movePagesTool } from "./move-pages.js";
import { offerChoicesTool } from "./offer-choices.js";
import {
  getAiSpendTool,
  getEmailConfigTool,
  getGatewayAnalyticsTool,
  getMediaSettingsTool,
  getPluginTool,
  listBugReportsTool,
  listGatewayRequestsTool,
  listRateLimitProfilesTool,
} from "./operator-dashboard-tools.js";
import {
  deletePageTypesManyTool,
  listPageTypesTool,
  setPageTypeSeoManyTool,
  upsertPageTypesManyTool,
} from "./page-type-tools.js";
import { patchPageModuleFieldsTool } from "./patch-page-module-fields.js";
import { PLUGIN_BATCH_TOOLS } from "./plugin-batch-tools.js";
import { PLUGIN_CONFIG_TOOLS } from "./plugin-config-tools.js";
import {
  listPluginGrantsTool,
  listPluginInstallationsTool,
  proposeApprovePluginReleaseTool,
  proposeRevokePluginCapabilityTool,
  rejectPluginTool,
  reloadPluginTool,
  revalidatePluginTool,
} from "./plugin-lifecycle-tools.js";
import { PLUGIN_SOURCE_TOOLS } from "./plugin-source-tools.js";
import { proposeDeployPromoteTool, proposeDeployRollbackTool } from "./propose-deploy-promote.js";
import { proposeExternalRedirectTool } from "./propose-external-redirect.js";
import {
  getAiBudgetsTool,
  getGatewaySettingsTool,
  getMailCapsTool,
  listAiPricingTool,
  proposeRotateGatewayCookieSecretTool,
  proposeSetAiBudgetTool,
  proposeSetAiPricingTool,
  proposeSetGatewaySettingsTool,
  proposeSetMailCapsTool,
  proposeSetPluginAiCostCapTool,
  proposeSetTranslationModelTool,
} from "./propose-owner-settings.js";
import { getSiteSeoTool, proposeSetSiteSeoTool } from "./propose-set-site-seo.js";
import { proposeSiteImportTool } from "./propose-site-import.js";
import { proposeSkillTool } from "./propose-skill.js";
import {
  proposeActivateThemeTool,
  proposeAiProvidersClearKeyTool,
  proposeAiProvidersSetTool,
  proposeCreateThemeTool,
  proposeDeleteThemeTool,
  proposeDomainAddTool,
  proposeDomainReconnectTool,
  proposeDomainRemoveTool,
  proposeEmailConfigSetTool,
  proposeLayoutDeleteTool,
  proposeLayoutUpdateTool,
  proposeMcpTokenCreateTool,
  proposeMcpTokenRevokeTool,
  proposeRevertModuleTool,
  proposeRevertPageTool,
  proposeRevertSiteTool,
  proposeRevertTemplateTool,
  proposeRoleCreateTool,
  proposeRoleDeleteTool,
  proposeRoleUpdatePermissionsTool,
  proposeTemplateDeleteTool,
  proposeTemplateUpdateTool,
  proposeUninstallPluginTool,
  proposeUrlMigrationTool,
  proposeUserCreateTool,
  proposeUserDeleteTool,
  proposeUserSetRolesTool,
} from "./propose-tools-batch.js";
import {
  checkStageAuditTool,
  getQualityAuditTool,
  listQualityAcceptancesTool,
  listQualityAuditsTool,
} from "./quality-audit-tools.js";
import {
  acceptQualityFindingsTool,
  getPublishGateTool,
  publishDespiteFailedAuditTool,
  retryQualityAuditTool,
} from "./quality-gate-tools.js";
import { queryPageHtmlTool } from "./query-page-html.js";
import { readContentTool } from "./read-content.js";
import { readPageMoreTool } from "./read-page-more.js";
import { checkPageContentInventoryTool, detectImportBoilerplateTool } from "./rebuild-quality.js";
import { regenerateMediaVariantsTool } from "./regenerate-media-variants.js";
import { removeModuleFromTool } from "./remove-module-from.js";
import { repointPageTemplateTool } from "./repoint-page-template.js";
import { retryToolCallTool } from "./retry-tool-call.js";
import { revertChatChangesTool } from "./revert-chat-changes.js";
import { screenshotExternalPageTool } from "./screenshot-external-page.js";
import { screenshotPageTool } from "./screenshot-page.js";
import { getSecurityHeadersTool, proposeSetSecurityHeadersTool } from "./security-header-tools.js";
import { sendTestEmailTool } from "./send-test-email.js";
import { setContentInstanceValuesManyTool } from "./set-content-instance-values-many.js";
import { setHomePageTool } from "./set-home-page.js";
import { setMediaAltManyTool } from "./set-media-alt-many.js";
import { setMediaSourceManyTool } from "./set-media-source-many.js";
import { setMediaVisibilityManyTool } from "./set-media-visibility-many.js";
import { setNotFoundPageTool } from "./set-not-found-page.js";
import { setPageModuleContentManyTool } from "./set-page-module-content-many.js";
import { setPageSeoManyTool } from "./set-page-seo-many.js";
import { setPagesStatusManyTool } from "./set-pages-status-many.js";
import { setPlacementContentTool } from "./set-placement-content.js";
import { setSiteDefaultsTool } from "./set-site-defaults.js";
import { setSiteIdentityTool } from "./set-site-identity.js";
import { setTemplateLayoutTool } from "./set-template-layout.js";
import { setThemeAssetTool } from "./set-theme-asset.js";
import { setThemeMetaTool } from "./set-theme-meta.js";
import { siteMemoryProposeTool } from "./site-memory-propose.js";
import { spawnSubagentsTool, spawnSubagentTool } from "./spawn-subagent.js";
import { getStageStatusTool } from "./stage-status-tool.js";
import {
  getStagingAccessTool,
  proposeRotateStagingCredentialsTool,
  proposeSetStagingAccessTool,
  proposeSetStagingHostTool,
} from "./staging-access-tools.js";
import {
  getSiteDefaultsTool,
  listAiProvidersTool,
  listDomainsTool,
  listEntityLocksTool,
  listPendingProposalsTool,
  listRolesTool,
  listUsersTool,
} from "./state-read-tools.js";
import {
  getStaticFileTool,
  listStaticFilesTool,
  proposeDeleteStaticFilesTool,
  proposeSetStaticFilesTool,
} from "./static-file-tools.js";
import { submitPluginTool } from "./submit-plugin.js";
import { submitResultTool } from "./submit-result.js";
import { tuneRateLimitTool } from "./tune-rate-limit.js";
import { updateRedirectChangesTool } from "./update-redirect-changes.js";
import { updateThemeTokensTool } from "./update-theme-tokens.js";
import { getVisitorAiTool, proposeSetVisitorAiTool } from "./visitor-ai-tools.js";

let processRegistry: ToolRegistry | null = null;

/**
 * #1253 — the process's one registry of shipped tools. The core tools do
 * not change while a process runs (plugin tools live in the plugin host's
 * own registry), so request paths share this instance instead of
 * registering ~220 tools again on every call; a registry holds no
 * per-call state. A caller that needs a registry it may change builds its
 * own with {@link createDefaultToolRegistry}.
 */
export function defaultToolRegistry(): ToolRegistry {
  processRegistry ??= createDefaultToolRegistry();
  return processRegistry;
}

/**
 * Registers every shipped tool against a fresh ToolRegistry. Tests can
 * spin up their own registry with a subset; production uses this one.
 */
export function createDefaultToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  // Claude-Code-style read/edit/grep over DB-stored bodies (html/css/js).
  // read_content = windowed line-numbered Read; edit_content = surgical
  // string-replace Edit (cheaper + minimal diff than re-emitting via
  // update_modules_many); grep_content = catalog-wide search. One registry
  // (content-edit/registry.ts) backs all three (CLAUDE.md §1A DRY).
  registry.register(readContentTool);
  registry.register(
    withPluginModuleHints(editContentTool, (i) =>
      i.entityKind === "module" && i.field === "html" ? [i.entityId] : [],
    ),
  );
  registry.register(grepContentTool);
  // #917 — targeted text edits of one placement (escaped plain text, so no
  // markup guard needed); the same op Live Edit's in-place editing uses.
  registry.register(patchPageModuleFieldsTool);
  // issue #299 — bulk-first build path (CLAUDE.md §11): one call builds a
  // page (modules + content + placements); the _many variants batch
  // incremental passes on existing pages. #820 — every field-value write
  // carries the repeated-markup hint (withFieldMarkupGuard).
  registry.register(
    withFieldMarkupGuard(
      buildPageTool,
      buildPageValues,
      (i) => ({
        moduleIds: i.modules.flatMap((m) => (typeof m.moduleId === "string" ? [m.moduleId] : [])),
      }),
      // #1256 — one page: its cards (detached card modules included) are one listing.
      (i) => [buildPageValues(i)],
    ),
  );
  registry.register(
    withFieldMarkupGuard(
      setPageModuleContentManyTool,
      (i) => i.items.map((x) => x.contentValues),
      (i) => placementTargets(i.items),
      // #1256 — the placements of one page are one page's links.
      (i) =>
        listingGroupsByPage(
          i.items,
          (x) => x.pageId,
          (x) => x.contentValues,
        ),
    ),
  );
  registry.register(
    withFieldMarkupGuard(
      createContentInstancesTool,
      (i) => i.items.map((x) => x.values),
      (i) => ({ moduleIds: i.items.map((x) => x.moduleId) }),
    ),
  );
  // v0.12.0 — content_instances + placement binding tools.
  registry.register(listContentInstancesTool);
  registry.register(getContentInstanceTool);
  registry.register(getPluginDraftRowsTool);
  // `_many` tools via the DRY makeBulkTool factory (CLAUDE.md §11: one item
  // is the n=1 case; retired singular names alias here — retired-tools.ts).
  registry.register(
    withFieldMarkupGuard(
      setContentInstanceValuesManyTool,
      (i) => i.items.map((x) => x.values),
      (i) => ({ contentInstanceIds: i.items.map((x) => x.id) }),
    ),
  );
  registry.register(deleteContentInstancesTool);
  registry.register(setPlacementContentTool);
  registry.register(forkPlacementContentTool);
  // v0.5.12 — read tools for layouts / templates / pages. Once only
  // system-prompt text (and the AI had no fetch path when it lacked a
  // UUID); since the prompt became static they are the only source.
  registry.register(listLayoutsTool);
  registry.register(listPluginsTool);
  registry.register(activatePluginTool);
  registry.register(listTemplatesTool);
  registry.register(listPagesTool);
  registry.register(loadSkillTool);
  // issue #159 — the full module catalog (the system prompt carries none).
  registry.register(listModulesTool);
  // 2026-07-12 — clickable multiple-choice questions in the chat.
  registry.register(offerChoicesTool);
  // issue #163 — design-draft storage, generalised to growth-time variants
  // by #375 (workflows live in the site-genesis + design-preview skills).
  registry.register(saveDesignDraftTool);
  registry.register(listDesignDraftsTool);
  registry.register(selectDesignDraftTool);
  // issue #375 — inline chat presentation of one variant set.
  registry.register(presentDesignVariantsTool);
  // issue #164 — compiler stage 1: draft fact base for materialisation.
  registry.register(inspectDesignDraftTool);
  // issue #165 — per-site design language writer.
  // issue #189 / #278 — single-page external-site sensing (facet-selectable
  // glance) + homepage-driven page-type mapping for the migration flow.
  registry.register(inspectExternalPageTool);
  registry.register(readPageMoreTool);
  registry.register(queryPageHtmlTool);
  registry.register(screenshotExternalPageTool);
  registry.register(mapExternalPageTypesTool);
  // The #278 homepage-first flow maps page types from the homepage's own
  // nav/footer (map_external_page_types) instead of crawling everything and
  // grouping by structural signature; the #194 cluster-review tools and ops
  // were removed with it.
  // issue #198 — stored crawl screenshots as model-visible pixels.
  registry.register(getImportPageScreenshotTool);
  // 2026-07 — read a crawled page's content as Markdown + tokens + a screenshot
  // handle (never raw HTML) so the mass-import rebuild uses the stored crawl
  // instead of re-fetching the live site. Mirrors inspect_external_page.
  registry.register(getImportPageTool);
  // issue #422 — run-status polling + the id-bearing per-run page list;
  // every per-page import tool's importPageId comes from here.
  registry.register(listImportPagesTool);
  // issue #197 — rebuild notes + the migration's closing report.
  registry.register(addImportPageNotesTool);
  registry.register(getImportRunReportTool);
  // Epic #724 rollout E — the link migration report.
  registry.register(getLinkMigrationReportTool);
  // issue #280 — migration cost gate: record the operator's budget +
  // check cumulative spend against it (pause-and-ask, not auto-stop).
  registry.register(setMigrationBudgetTool);
  registry.register(checkRunBudgetTool);
  // issue #248 (WS2) — rebuild-quality checks: content-inventory
  // (no information loss) + repeated-subtree boilerplate detection.
  registry.register(checkPageContentInventoryTool);
  registry.register(detectImportBoilerplateTool);
  // issue #264 — per-page work-history log: read before touching a page,
  // append after a meaningful change, so later chats / fresh subagents keep
  // the intent without dragging the whole originating transcript.
  registry.register(getPageLogTool);
  registry.register(logPageEditTool);
  registry.register(siteMemoryProposeTool);
  // 2026-07 — the AI's defect channel: report a Caelo bug once, keep
  // working via a workaround, abort only when truly blocked.
  registry.register(bugReportTool);
  // #1275 — a kept failed write call is fixed with a patch, not a resend.
  registry.register(retryToolCallTool);
  // 2026-07 chunk audit — on-demand state endpoints for every context
  // chunk that had no read tool. The chunks are turn-start snapshots;
  // these fetch CURRENT state so the AI never repeats a confirmed write
  // because a stale chunk still shows the old value.
  registry.register(getSiteDefaultsTool);
  registry.register(listPendingProposalsTool);
  registry.register(listEntityLocksTool);
  registry.register(listUsersTool);
  registry.register(listRolesTool);
  registry.register(listAiProvidersTool);
  registry.register(listDomainsTool);
  // #696 — installed vs newest Caelo release; the AI informs, the Owner
  // installs at /settings/updates.
  registry.register(getCaeloVersionTool);
  // #696 Phase 2 — update history, one run's timeline, the auto-update
  // policy. Read-only: the Owner installs + changes the policy (step-up).
  registry.register(listCaeloUpdatesTool);
  registry.register(getCaeloUpdateTool);
  registry.register(getCaeloUpdatePolicyTool);
  // #696 Phase 4c — the self-hosted update agent's check-in (read-only).
  registry.register(getCaeloUpdateAgentTool);
  registry.register(getCaeloAutoUpdateStatusTool);
  // audit #2 — ONE module-placement tool routed by `target`
  // (page/layout/template). Replaces add_module_to_{page,layout,template};
  // adds reuse-by-moduleId on the layout target (the old asymmetry).
  registry.register(
    withFieldMarkupGuard(
      addModuleTool,
      (i) => (i.values ? [i.values] : []),
      (i) => ({ moduleIds: i.moduleId ? [i.moduleId] : [] }),
    ),
  );
  // v0.2.16 — place a plugin's output on a page (synthetic placeholder
  // module). Tier-1 plugins go live at next deploy; Tier-2 stubs reject
  // with a clear "execution runtime pending" message.
  // Epic #1893 — ready-made modules plugins ship, copied into the library.
  registry.register(listModuleTemplatesTool);
  registry.register(insertModuleTemplateTool);
  registry.register(createTemplateTool);
  // Explicit, URL-driven media import: the AI names the exact source-site
  // asset URLs (from inspect_external_page's image inventory) to pull into
  // the media library. Replaces the former scan-and-download migrate_media.
  registry.register(importMediaFromUrlsTool);
  // The full, searchable asset list behind inspect's top-20 `images` glance.
  registry.register(listPageAssetsTool);
  // audit #3 — page metadata (name / title / slug / template / status) is ONE
  // tool for 1..200 pages: update_pages_many. The former rename_page /
  // set_page_title / change_page_slug were thin single-field wrappers over
  // pages.update, and the slug side-effects now live in that op.
  registry.register(removeModuleFromTool);
  // P6.7.6 — layout layer. (add_module target='layout' handles placement;
  // registered above alongside page/template.)
  registry.register(setTemplateLayoutTool);
  registry.register(createLayoutTool);
  registry.register(setSiteDefaultsTool);
  // v0.11.4 (issue #76 follow-up) — AI-driven site identity capture
  // (Caelo is chat-first per §1A; no forms-based onboarding).
  registry.register(setSiteIdentityTool);
  // v0.6.0 W4 — composite bootstrap. Wraps the layouts / templates /
  // site_defaults chain. Idempotent — successive calls drive the
  // bootstrap forward across the propose/execute Owner-approval gap.
  registry.register(bootstrapSiteScaffoldTool);
  registry.register(revertChatChangesTool);
  // P6.7.7 — content-ops follow-ups.
  registry.register(duplicatePageTool);
  // 0184 — designate any page as the site root (per locale). Replaces the
  // reliance on a magic `home` slug for the homepage.
  registry.register(setHomePageTool);
  // 0284 (#802) — designate the page shipped as /404.html for unknown URLs.
  registry.register(setNotFoundPageTool);
  registry.register(repointPageTemplateTool);
  registry.register(moveModuleTool);
  // P7 — media library.
  registry.register(findMediaTool);
  // `_many` tools via the DRY makeBulkTool factory (CLAUDE.md §11: one item
  // is the n=1 case; retired singular names alias here — retired-tools.ts).
  registry.register(setMediaAltManyTool);
  registry.register(setMediaSourceManyTool);
  registry.register(setMediaVisibilityManyTool);
  // run #10 D4 — recovery for a media variant a page names but the asset lacks.
  registry.register(regenerateMediaVariantsTool);
  // Recovery for "stored files … are missing" deploy failures.
  registry.register(listMissingMediaTool);
  // P16 — AI image generation via the active provider's image endpoint.
  registry.register(generateImageTool);
  registry.register(editImageTool);
  registry.register(getImageCapabilitiesTool);
  // P8 — SEO sidecar tools.
  // Bulk `_many` variant via the DRY makeBulkTool factory (CLAUDE.md §11).
  registry.register(setPageSeoManyTool);
  registry.register(setPageTypeSeoManyTool);
  registry.register(autofillPageSeoManyTool);
  // P8 AI-first review pass — bulk variants + redirect surface.
  registry.register(findRedirectsTool);
  // Epic #724 (rollout F) — reference integrity: what Stage / Publish live say about internal links.
  registry.register(checkLinksTool);
  // #553 — quality gate read surface (Lighthouse audits after a Stage).
  registry.register(getQualityAuditTool);
  registry.register(checkStageAuditTool);
  // #1288 — where a Stage build stands, with an estimate of the time left.
  registry.register(getStageStatusTool);
  registry.register(listQualityAuditsTool);
  registry.register(listQualityAcceptancesTool);
  // #553 PR 2 — the Publish gate: read, retry, and the two in-chat
  // approval cards (accept findings / publish over a failed check).
  registry.register(getPublishGateTool);
  registry.register(retryQualityAuditTool);
  registry.register(acceptQualityFindingsTool);
  registry.register(publishDespiteFailedAuditTool);
  // v0.2.69 — render inspection. AI uses this BEFORE proposing CSS
  // / layout fixes so it sees the actual cascade instead of guessing.
  registry.register(inspectPageRenderTool);
  registry.register(inspectBuiltPageTool);
  // v0.3.1 — browser-mediated screenshot. For visual feedback only;
  // CSS pathology should use inspect_page_render instead.
  registry.register(screenshotPageTool);
  registry.register(bulkCreateRedirectsTool);
  registry.register(bulkDeleteRedirectsTool);
  // #1550 — Draft / Staged / discard / Go live now of pending redirect changes.
  registry.register(updateRedirectChangesTool);
  registry.register(bulkOptimizeSeoTool);
  // v0.2.33 — bulk variants for pages + modules (CLAUDE.md §11
  // "every routine domain ships a bulk variant"). delete_many for the
  // operator's "drop these N stale posts" case; update_many for
  // metadata edits across many pages/modules in one tool call.
  registry.register(deletePagesManyTool);
  registry.register(updatePagesManyTool);
  // 0263 — nested page URLs: reparent pages (subtree + 301s).
  registry.register(movePagesTool);
  registry.register(
    withPluginModuleHints(updateModulesManyTool, (i) => i.items.map((x) => x.moduleId)),
  );
  // v0.9.13 — singular + bulk status flip. Drafts are LIVE-EDIT ONLY;
  // only `published` pages ship to Stage / Production. Bulk variant
  // saves N round-trips when the user asks to flip a batch.
  registry.register(setPagesStatusManyTool);
  // P10A — AI proposes a new skill body for Owner review.
  registry.register(proposeSkillTool);
  // P10.5 — AI spawns subagents (single + plural) for parallel
  // reasoning. Same chat-runner code path; child runs with
  // excludedToolNames stripping these two so depth is capped at 1.
  registry.register(spawnSubagentTool);
  registry.register(spawnSubagentsTool);
  // Run #10 D2 — subagent structured final-answer channel. Visible
  // ONLY inside child sessions: the chat-runner excludes it whenever
  // ChatRunnerOptions.subagentResultCapture is absent (see
  // chat-runner/index.ts), mirroring how the spawn tools are excluded
  // FROM child sessions.
  registry.register(submitResultTool);
  // P11 — AI submits a Tier 2 plugin for Owner approval. Activation
  // is human-only (CLAUDE.md §2). Tier 1 plugins ship via human PR.
  registry.register(submitPluginTool);
  // P13 — AI proposes a per-(plugin, op) rate-limit override (§11.A).
  registry.register(tuneRateLimitTool);
  // P14 — AI proposes a Site Import crawl (§11.A).
  registry.register(proposeSiteImportTool);
  // v0.2.19 — first deploy gate via §11.A. AI proposes a promote /
  // rollback; the operator approves on the chat's proposal card.
  // The execute side stays human-only.
  registry.register(proposeDeployPromoteTool);
  registry.register(proposeDeployRollbackTool);
  // v0.2.31 — propose tools for every gated domain shipped in
  // v0.2.20 → v0.2.30. The underlying *.propose_* ops were already
  // registered in the operation registry; this surfaces them as
  // chat-runner-callable tools so the AI can actually queue
  // proposals through the standard tool-call loop.
  registry.register(proposeLayoutUpdateTool);
  registry.register(proposeUrlMigrationTool);
  registry.register(proposeUninstallPluginTool);
  // Plugin lifecycle steps that were Owner-panel-only: grants (read +
  // gated revoke) and the routine reject / revalidate of a submission.
  registry.register(listPluginGrantsTool);
  registry.register(listPluginInstallationsTool);
  registry.register(proposeRevokePluginCapabilityTool);
  registry.register(proposeApprovePluginReleaseTool);
  registry.register(rejectPluginTool);
  registry.register(revalidatePluginTool);
  registry.register(reloadPluginTool);
  registry.register(proposeLayoutDeleteTool);
  registry.register(proposeUserCreateTool);
  registry.register(proposeUserSetRolesTool);
  registry.register(proposeUserDeleteTool);
  registry.register(proposeRoleCreateTool);
  registry.register(proposeRoleUpdatePermissionsTool);
  registry.register(proposeRoleDeleteTool);
  registry.register(proposeRevertSiteTool);
  registry.register(proposeRevertPageTool);
  registry.register(proposeRevertTemplateTool);
  registry.register(proposeRevertModuleTool);
  registry.register(proposeEmailConfigSetTool);
  registry.register(proposeAiProvidersSetTool);
  registry.register(proposeAiProvidersClearKeyTool);
  registry.register(proposeMcpTokenCreateTool);
  registry.register(proposeMcpTokenRevokeTool);
  registry.register(proposeTemplateUpdateTool);
  registry.register(proposeTemplateDeleteTool);
  registry.register(proposeDomainAddTool);
  registry.register(proposeDomainRemoveTool);
  registry.register(proposeDomainReconnectTool);
  // Site SEO settings (base URL, sitemap, Organization JSON-LD): §11.A gated
  // write + the read the AI checks first.
  registry.register(proposeSetSiteSeoTool);
  registry.register(getSiteSeoTool);
  // §11.A — Owner settings the AI had no path to: AI budgets, AI pricing,
  // gateway settings. Read companions + gated proposals.
  registry.register(getAiBudgetsTool);
  registry.register(listAiPricingTool);
  registry.register(getGatewaySettingsTool);
  registry.register(proposeSetAiBudgetTool);
  registry.register(proposeSetAiPricingTool);
  registry.register(proposeSetGatewaySettingsTool);
  registry.register(proposeSetTranslationModelTool);
  registry.register(proposeSetPluginAiCostCapTool);
  registry.register(proposeSetMailCapsTool);
  registry.register(getMailCapsTool);
  // Epic #1893 part C — the site's mail design and the gateways' mail settings.
  registry.register(getMailDesignTool);
  registry.register(setMailFrameTool);
  registry.register(setMailTemplatesManyTool);
  registry.register(previewMailTool);
  registry.register(sendTestMailTool);
  registry.register(getGatewayMailTool);
  registry.register(proposeSetGatewayMailTool);
  // #1654 — the visitor AI: settings through the owner-settings gate.
  registry.register(proposeSetVisitorAiTool);
  registry.register(getVisitorAiTool);
  registry.register(proposeRotateGatewayCookieSecretTool);
  // Issue #650 — the protected staging domain's access gate.
  registry.register(getStagingAccessTool);
  registry.register(proposeSetStagingAccessTool);
  registry.register(proposeRotateStagingCredentialsTool);
  registry.register(proposeSetStagingHostTool);
  // Issue #1461 — static files on the site's domain.
  // Data imports (docs/data-imports.md): the shared tools, and one
  // `import_<kind>` per kind that can be imported now.
  registry.register(listDataImportsTool);
  registry.register(getDataImportTool);
  registry.register(undoDataImportTool);
  registry.register(requestDataUploadTool);
  registry.provide(importKindTools);
  registry.register(listStaticFilesTool);
  registry.register(getSecurityHeadersTool);
  registry.register(proposeSetSecurityHeadersTool);
  registry.register(getStaticFileTool);
  registry.register(proposeSetStaticFilesTool);
  registry.register(proposeExternalRedirectTool);
  registry.register(proposeDeleteStaticFilesTool);
  // Epic #1644 (#1645) — every plugin's declared configuration.
  for (const tool of PLUGIN_CONFIG_TOOLS) registry.register(tool as never);
  for (const tool of PLUGIN_BATCH_TOOLS) registry.register(tool as never);
  // #1990 — external data sources of plugins.
  for (const tool of PLUGIN_SOURCE_TOOLS) registry.register(tool as never);
  // v0.2.37 — AI can withdraw its own pending proposals.
  registry.register(cancelProposalTool);
  // v0.11.0 — themes primitive (#45). Routine + the §11.A propose
  // wrappers for create / activate / delete.
  registry.register(findFontsTool);
  registry.register(inspectFontTool);
  registry.register(previewTypographyTool);
  registry.register(acquireFontTool);
  registry.register(listFontVariantsTool);
  registry.register(listThemesTool);
  registry.register(getThemeTool);
  registry.register(updateThemeTokensTool);
  // v0.11.4 (issue #76 follow-up) — record design intent + read history.
  registry.register(setThemeMetaTool);
  registry.register(listThemeHistoryTool);
  registry.register(setThemeAssetTool);
  registry.register(duplicateThemeTool);
  registry.register(importThemeTool);
  registry.register(exportThemeTool);
  registry.register(proposeCreateThemeTool);
  registry.register(proposeActivateThemeTool);
  registry.register(proposeDeleteThemeTool);
  // Agent-tool parity (CLAUDE.md §11: "an op the AI could call but has no
  // tool for" is a review-pass item). Each closes an operator button the
  // AI could not press; src/__tests__/agent-tool-parity.test.ts keeps the
  // op ↔ tool parity from regressing.
  registry.register(deployStagingTool);
  registry.register(verifyDomainsTool);
  registry.register(verifyDnsRecordsTool);
  registry.register(deleteMediaManyTool);
  registry.register(deleteModulesManyTool);
  registry.register(acceptImportPagesTool);
  registry.register(cleanupImportRunTool);
  registry.register(resolveImportLinksTool);
  registry.register(sendTestEmailTool);
  registry.register(checkEmailDomainTool);
  // Agent-tool parity, part 2: the operator dashboards and maintenance
  // reads/writes the exceptions file listed as gaps.
  registry.register(getAiSpendTool);
  registry.register(getPluginTool);
  registry.register(getGatewayAnalyticsTool);
  registry.register(listGatewayRequestsTool);
  registry.register(listRateLimitProfilesTool);
  registry.register(getEmailConfigTool);
  registry.register(listBugReportsTool);
  registry.register(getMediaSettingsTool);
  registry.register(listSnapshotsTool);
  registry.register(getSnapshotTool);
  registry.register(getModuleImpactTool);
  registry.register(listUnpublishedChangesTool);
  // issue #620 — the shared draft: the AI may Stage; undo per chat;
  // isolated branches for experiments and migrations.
  registry.register(stageChangesTool);
  registry.register(undoThisChatTool);
  registry.register(startIsolatedBranchTool);
  registry.register(listMediaUsagesTool);
  registry.register(getPageSeoTool);
  registry.register(listStaleSeoPagesTool);
  registry.register(refreshPagePathTool);
  registry.register(listImportRunsTool);
  registry.register(logImportEventsTool);
  registry.register(listSkillPinDefaultsTool);
  registry.register(setSkillPinDefaultsTool);
  // Epic #1107 — lists (menus, footer links, categories, tags and any
  // repeated data), their types, and page types (docs/lists.md §12).
  registry.register(listListTypesTool);
  registry.register(upsertListTypesManyTool);
  registry.register(deleteListTypesManyTool);
  registry.register(listListsTool);
  registry.register(getListTool);
  registry.register(upsertListsManyTool);
  registry.register(patchListItemsManyTool);
  registry.register(deleteListsManyTool);
  registry.register(promoteLocalListTool);
  registry.register(previewListSourceTool);
  registry.register(listPageTypesTool);
  registry.register(upsertPageTypesManyTool);
  registry.register(deletePageTypesManyTool);
  return registry;
}

export { type ToolContext, ToolRegistry, type ToolResult } from "./dispatch.js";
