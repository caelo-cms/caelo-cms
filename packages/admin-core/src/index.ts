// SPDX-License-Identifier: MPL-2.0

// issue #150 — theme web-font resolver. Canonical implementation lives
// in the static-generator (admin-core already depends on that app for
// deploy publishing; hosting it here would close a module cycle).
export {
  clearFontResolverMemo,
  defaultFontsCacheDir,
  type ResolvedThemeFonts,
  type ResolveThemeFontsArgs,
  resolveThemeFonts,
} from "@caelo-cms/static-generator";
export * from "./ai/chat-runner.js";
export { drainAfterMainLineWrites, drainsAfterCommit } from "./ai/consumer-hold.js";
// issue #298 — the calls×context import cost model + calibration helpers.
export * from "./ai/import-cost-model.js";
export * from "./ai/model-catalog.js";
export { makePluginImageProvider } from "./ai/plugin-image-provider.js";
export { transformPluginImage } from "./ai/plugin-image-transform.js";
export { makePluginTextProvider } from "./ai/plugin-text-provider.js";
// issue #412 — server-side screenshot_page backend: in-process capture
// service + the signed branch-scoped tokens its browser presents (the
// admin's preview-screenshot + asset routes verify them).
export {
  capturePreviewScreenshot,
  type PreviewScreenshotResult,
  type PreviewScreenshotViewport,
  resolvePreviewSelfOrigin,
} from "./ai/preview-screenshot.js";
export {
  mintPreviewScreenshotToken,
  PREVIEW_SCREENSHOT_TOKEN_HEADER,
  type PreviewScreenshotTokenVerification,
  verifyPreviewScreenshotToken,
} from "./ai/preview-screenshot-token.js";
export * from "./ai/pricing-cache.js";
export * from "./ai/provider.js";
export {
  checkProviderKeyHealth,
  configureProviderResolver,
  getActiveProvider,
  getProviderByName,
  invalidateProviderCache,
  isMcpOnlyInstall,
  knownProviderNames,
  type ProviderKeyHealth,
} from "./ai/provider-resolver.js";
export * from "./ai/providers/index.js";
export {
  type ApprovedToolCallResult,
  approveQueuedToolCall,
} from "./ai/queued-tool-approval.js";
export {
  awaitScreenshot,
  clearPendingScreenshots,
  deliverScreenshot,
  failScreenshot,
  type ScreenshotCaptureMeta,
  type ScreenshotViewportSource,
} from "./ai/screenshot-orchestrator.js";
export * from "./ai/system-prompt.js";
export type { ClippedTextResult } from "./ai/tools/_clipped-text-report.js";
// v0.2.77 — describeError reused by SvelteKit form actions to surface
// the underlying QueryError reason (e.g. "Staging build failed: ...").
export { describeError } from "./ai/tools/_describe-error.js";
// #1330 — the admin's own renders of the protected staging site.
export { setStagingCaptureAccess } from "./ai/tools/_external-screenshotter.js";
export * from "./ai/tools/index.js";
export * from "./audit.js";
export {
  BugIntakeClient,
  bugIntakeUrl,
  DEFAULT_BUG_INTAKE_URL,
} from "./bug-forwarding/client.js";
// #1574 — a Stage, Publish live or production build inside the request its
// carrier job holds open, so it ends even when nobody waits for it.
export { carryStage, executeBuild, type StageAnswer } from "./build-carrier/carry.js";
export { stagingCaptureAccess } from "./capture/staging-access.js";
// P11.5 audit fix #3 — exposed for plugin-host's PluginHostInfra DI.
export { sweepChatImagesOnce } from "./chat-image-gc-worker.js";
export * from "./csrf.js";
export {
  type DataImportReport,
  runDataImport,
  undoDataImport,
} from "./data-imports/run.js";
// #1008 — the Stage warning for a build made while active plugins did not run.
export {
  type DeployPluginProblem,
  describeStagedPluginProblems,
} from "./deploy/plugin-problems.js";
export type { RenderReport } from "./deploy/render-failures.js";
// #842 — a staged run that cannot be read as the build it claims to be.
export { StagedRunError } from "./deploy/staged-build-files.js";
// #650 — which installs serve staging at a protected staging.<domain>.
export { stagingServedByGateway } from "./deploy/staging-domain.js";
// #1330 — the staging host's DNS records, for Settings → Updates.
export {
  readStagingHostDns,
  type StagingDnsRecord,
  type StagingHostDns,
} from "./deploy/staging-host-dns.js";
// #1257 — the Stage warning for page lists cut at the query cap.
export {
  describeTruncatedLists,
  type TruncatedListReport,
} from "./deploy/truncated-lists.js";
// #724 — the Stage warning for links to pages a build does not contain.
export {
  describeUnpublishedLinks,
  type UnpublishedLinkTarget,
} from "./deploy/unpublished-links.js";
export * from "./editor/active-page.js";
export * from "./editor/editor-reads.js";
export * from "./editor/plugin-workflows.js";
// Epic #1893 part C — the declared mails the admin sends itself.
export {
  ADMIN_MAIL_SEND_BOUND_MS,
  type AdminMailSenderDeps,
  createAdminMailSender,
} from "./email/declared-send.js";
export {
  type GatewayMailKeyResult,
  removeGatewayMailKey,
  storeGatewayMailKey,
} from "./email/gateway-mail-key.js";
export {
  type DeliverResetEmailArgs,
  deliverPasswordResetEmail,
  passwordResetEmailProblem,
  type ResetEmailContext,
} from "./email/password-reset.js";
// #1990 — external data sources of plugins.
export { createSourceFetcher } from "./external-sources/fetch.js";
export {
  PLUGIN_SOURCE_OPS,
  type PluginSourceView,
  pluginSourceView,
} from "./external-sources/ops.js";
export {
  confirmHeldSource,
  describeSourceRun,
  runSourceNow,
} from "./external-sources/run-now.js";
export {
  createGatewayRefresher,
  GATEWAY_REFRESH_TIMEOUT_MS,
  type GatewayRefresher,
  type IdTokenSource,
  metadataIdTokens,
} from "./gateway-refresh.js";
// issue #1375 — MCP back-pressure: 429 + Retry-After on a saturated admin pool.
export * from "./incident/install.js";
// #1776 — the job capacity ledger: what the jobs may use, and who runs or waits.
export {
  type CapacityReading,
  CHECK_FULL_SPEED_VCPU,
  FULL_SPEED_VCPU,
  indexTasksAlone,
  inProcessBudget,
  quotaBudget,
} from "./job-capacity/budget.js";
export { lighthouseRunsFor } from "./job-capacity/plan.js";
export type { LinkNotice } from "./links/link-notice.js";
// #1215 — live-refresh topics instead of editor timer polling.
export {
  type EntityChangeListener,
  type LiveFanOut,
  type LiveFanOutOptions,
  type LiveTopicListener,
  liveTopicsPayload,
  parseLiveTopicsPayload,
  publishLiveTopics,
  startLiveFanOut,
  subscribeEntityChanges,
  subscribeLiveTopics,
  type WaitForLiveTopicsOptions,
  waitForLiveTopics,
} from "./live-events.js";
export { lockPluginRow } from "./locks.js";
export * from "./mcp-back-pressure.js";
export { assertDurableMediaRoot, type MediaStorageSetup } from "./media/durable-root.js";
export * from "./media/pipeline.js";
export { resolvePrivatePreviewImages } from "./media/private-preview-images.js";
export { sanitizeSvg } from "./media/sanitize-svg.js";
export * from "./media/storage.js";
// #589 — approver permissions declared on the §11.A executor ops.
export { approverPermissionsOf } from "./ops/_approver-permission.js";
export * from "./ops/auth.js";
// The Draft changes panel: one conversation's changes in the operator's words.
export type { DraftSummary, DraftSummaryRow } from "./ops/chat/draft-summary.js";
// Epic #1893 — module templates: the library's copies of plugin templates.
export type { TemplateCopy } from "./ops/content/module-templates.js";
// #971 — credentials an approval produced, collected by the approver in the admin.
export {
  type CredentialHandoffRef,
  type CredentialKind,
  HANDOFF_LOCATIONS,
} from "./ops/credential_handoffs.js";
export * from "./ops/deploy.js";
// The Publish live review: what the next Publish live changes for visitors.
export type { PublishPreview } from "./ops/deploy-publish-preview.js";
// issue #297 — pure cost-gate math for the approve UI (shows the ceiling a
// click will arm; requires a budget input when the estimate failed).
export {
  deriveCeilingFromEstimate,
  ESTIMATE_CEILING_SAFETY_FACTOR,
  formatMicrocentsAsMoney,
  microcentsToMajorUnits,
} from "./ops/imports-cost.js";
export type { CapacityBooking } from "./ops/job_capacity.js";
// #1735 — each plugin's daily mail caps, as Settings → Plugins shows them.
export type { PluginMailCapEntry } from "./ops/mail/plugin-caps.js";
export {
  type PlatformUpdateEvent,
  type PlatformUpdateRequest,
  startUpgraderFor,
} from "./ops/platform-update-requests.js";
export type {
  SchedulerStatus,
  UpdateNotification,
} from "./ops/platform-update-scheduler.js";
// #696 — installed vs newest release; Settings → Updates reads it.
export { type PlatformUpdateStatus, UPDATES_PATH } from "./ops/platform-updates.js";
// #2047 — what an update declares differently from the running version, for
// Settings → Plugins → Installations (the #1420 dialog's words).
export { describeManifestChanges, type ManifestChange } from "./ops/plugins/manifest-changes.js";
export {
  configurePluginUninstallFinalizer,
  type PluginUninstallFinalizer,
} from "./ops/plugins/uninstall.js";
export type { RedirectSyncTargetStatus } from "./ops/redirect_sync.js";
// #1550 — redirects as draft state: the list rows and what Publish live ships.
export type { RedirectRule } from "./ops/redirects.js";
export type { PlannedRedirectChange, RedirectReleasePlan } from "./ops/redirects_release.js";
export * from "./ops/roles.js";
// Issue #806 — remote MCP: the credential an /api/mcp/remote/* request
// carries into the mcp.* ops, and its request-time resolution.
export {
  MCP_CLIENT_HEADER,
  type McpRemoteCredential,
  type McpRemoteSurface,
  mcpClientKey,
  mcpRemoteSurface,
} from "./ops/security/mcp_credential.js";
// #1253 — the Power-MCP steps for a principal resolved once per request.
export {
  type PowerExecuteInput,
  type PowerOpenSessionInput,
  type PowerResult,
  powerApprovalOutcome,
  powerBridge,
  powerExecuteTool,
  powerGetContext,
  powerListTools,
  powerNoWorkSessionMessage,
  powerOpenSession,
} from "./ops/security/mcp_power.js";
export {
  type McpPrincipal,
  type RemoteMcpRefusal,
  resolveRemoteMcpPrincipal,
} from "./ops/security/mcp_principal.js";
export type {
  McpRemoteAccessBlockRow,
  McpRemoteConnectionRow,
} from "./ops/security/mcp_remote_connections.js";
// P17 PR4 — MCP bridge wiring helper.
export { configureMcpBridge } from "./ops/security/mcp_tokens.js";
export { STEP_UP_SIGNED_OUT } from "./ops/step-up.js";
// Operator access (Google IAP) follows user changes made in the panel too.
export {
  describeOperatorAccessSync,
  latestOperatorAccessRun,
  type OperatorAccessSync,
  setOperatorAccessTriggerForTests,
  syncOperatorAccess,
} from "./ops/user_access.js";
export * from "./ops/users.js";
export {
  PROVIDER_HARD_LIMIT_HINT,
  VISITOR_AI_PROVIDERS,
  type VisitorAiSettings,
  visitorAiSettingsShape,
} from "./ops/visitor_ai.js";
export * from "./password.js";
export * from "./permissions.js";
// #696 Phase 5 — the auto-update scheduler (a task on the #1140 scheduler tick).
export {
  type CheckReleasesNowResult,
  checkReleasesNow,
  RELEASE_CHECK_COOLDOWN_MS,
  type ReleaseFetch,
  type ReleaseListReader,
  type ReleaseListSource,
  registryReleaseListReader,
} from "./platform-updates/release-check.js";
export {
  type ManifestReader,
  readReleaseFacts,
  registryManifestReader,
} from "./platform-updates/release-facts.js";
export {
  type AutoUpdateSchedulerOpts,
  runAutoUpdateTick,
  type UpgraderResolver,
} from "./platform-updates/scheduler.js";
// #819 — which job installs a release (upgrader or converge job).
export {
  chooseUpdateRoute,
  type LastUpdateAttempt,
  type UpdateRoute,
  type UpdateRouteInput,
} from "./platform-updates/update-route.js";
export {
  PLUGIN_BATCH_JOB_ENV_VAR,
  PLUGIN_BATCH_SERVICE_ACCOUNT_ENV_VAR,
} from "./plugin-batches/job-kind.js";
// Epic #1644 (R5, #1646) — plugin batches.
export { PLUGIN_BATCH_OPS } from "./plugin-batches/ops.js";
export {
  bootstrapPluginBatchTriggers,
  enqueueStageBatches,
  pluginBatchTaskKey,
  pluginBatchTasks,
} from "./plugin-batches/triggers.js";
// #1155 — the plugin-data build, a task on the #1140 scheduler tick.
export { type PluginDataTickResult, runPluginDataBuildIfDue } from "./plugin-data/worker.js";
// issue #946 / #1217 — the preview document's shape (CSP sandbox, inlined
// fonts), shared by the admin's preview routes and the capture job.
export {
  fontCacheFile,
  inlinePreviewFonts,
  PREVIEW_DOCUMENT_CSP,
  previewDocumentHeaders,
} from "./preview-document.js";
export * from "./public-projection.js";
// #1359 — a queued quality audit's job (the audit runs in it, not in the admin).
export { startQualityAuditJob } from "./quality/start-audit-job.js";
export * from "./rate-limit.js";
// #1157 — the live redirects on the hosting: the boot refresh of a stale live release.
export {
  refreshStaleLiveReleaseAtBoot,
  retireLegacyStagingPreviewsAtBoot,
} from "./redirect-sync-worker.js";
export * from "./register.js";
export type { ReleaseCheckOpts } from "./release-check-worker.js";
// #1359 — reporting jobs: long work in a container job that reports back.
export {
  type AdmittedReport,
  admitJobReport,
  handleJobReport,
  type ReportResponse,
} from "./reporting-jobs/dispatch.js";
export { inProcessJobLauncher } from "./reporting-jobs/in-process.js";
export { reportingJobKind } from "./reporting-jobs/kinds.js";
export { setInProcessJobLauncher } from "./reporting-jobs/launcher.js";
export {
  isReportingJobKind,
  JOB_TOKEN_HEADER,
  KEEPALIVE_SECONDS,
  MAX_REPORT_BODY_BYTES,
  type ReportingJobKind,
} from "./reporting-jobs/protocol.js";
// #1764 — the project's Cloud Run CPU quota.
export {
  MAX_JOB_TASKS,
  MAX_LIGHTHOUSE_TASKS,
  type QuotaReading,
  quotaConsoleUrl,
  readInstallRunQuota,
} from "./reporting-jobs/run-capacity.js";
// #1140 — the scheduler tick: the core maintenance tasks, the plugin
// workers, and the tick that runs what is due.
export { mintTickToken } from "./scheduler/clock.js";
export { type CoreTaskDeps, coreScheduledTasks } from "./scheduler/core-tasks.js";
export { PLUGIN_SOURCES_TASK_KEY, pluginSourcesTask } from "./scheduler/plugin-sources.js";
export {
  draftFeedPassesTask,
  pluginChangeConsumersTask,
  pluginWorkerTasks,
} from "./scheduler/plugin-workers.js";
export type { ScheduledTask, TaskCadence } from "./scheduler/task.js";
export {
  runSchedulerTick,
  type SchedulerTickReport,
  type TaskRunReport,
  tickBudgetFor,
} from "./scheduler/tick.js";
// #914 — Settings → Google sign-in: the install's one Google OAuth client
// (IAP browser login, IAP programmatic access, remote-MCP broker).
export {
  type GoogleSignInConfigureResult,
  type GoogleSignInPreflightResult,
  googleSignInClientInputSchema,
  preflightGoogleSignInClient,
  RE_LOGIN_NOT_CONFIRMED,
  recheckGoogleSignIn,
  removeGoogleSignInClient,
  saveGoogleSignInClient,
} from "./security/google-sign-in/configure.js";
// #967 — the preflight against Google's public OAuth endpoints, and its
// recorded answers (the Playwright stand-in replays them).
export {
  oauthClientConsoleUrl,
  type PreflightDeps,
  type PreflightLine,
} from "./security/google-sign-in/preflight.js";
export {
  type RecordedGoogleClients,
  recordedGoogleOAuthFetch,
} from "./security/google-sign-in/recorded-google-oauth.js";
export {
  checkClientRedirectUris,
  type GoogleSignInAvailability,
  googleSignInAvailability,
  type SelfCheckLine,
} from "./security/google-sign-in/setup.js";
export {
  createIapVerifier,
  IAP_ASSERTION_HEADER,
  type IapKeyProvider,
  type IapVerifier,
  iapVerifier,
  setIapVerifierForTests,
} from "./security/iap-assertion.js";
export {
  iapTestKeyPair as iapTestKeyPairForTests,
  signIapTestAssertion as signIapTestAssertionForTests,
} from "./security/iap-assertion.test-helpers.js";
export {
  currentIdentityGate,
  emailsNeedingSignInClient,
  GOOGLE_SIGN_IN_SETTINGS_PATH,
  googleIapGate,
  type IdentityGate,
  isNonOrganisationEmailDomain,
  provenOrganisationDomain,
  setIdentityGateEnvForTests,
} from "./security/identity-gate.js";
export {
  GOOGLE_MANAGED_IAP_CLIENT_IDS,
  offerOrganisationConfirmation,
  organisationProofEnabled,
} from "./security/managed-iap-clients.js";
export type { OperatorAccessTrigger } from "./security/operator-access/gcp-job-trigger.js";
// #970 — the sync job's per-run report (refused members = done with warnings).
export {
  classifySyncRun,
  type RecordedSyncRun,
  refusedMembersMessage,
  type SyncRunReport,
} from "./security/operator-access/run-report.js";
export {
  type OrganisationProof,
  type OrganisationProofDeps,
  proveOrganisation,
  proveOrganisationFromRequest,
} from "./security/organisation-proof.js";
export {
  ensureOwnerBootstrapToken,
  type OwnerBootstrapDeps,
  type OwnerBootstrapGate,
} from "./security/owner-bootstrap-secret.js";
// #806 — Settings → MCP → Remote: availability and the broker's self-check.
export {
  type RemoteMcpAvailability,
  remoteMcpAvailability,
  runRemoteMcpSelfCheck,
} from "./security/remote-mcp/setup.js";
// P12+ at-rest secret encryption (project KEK + AES-GCM).
export {
  decryptSecret,
  deriveKekSubkey,
  type EncryptedSecret,
  encryptSecret,
  generateKekHex,
  kekFingerprint,
} from "./security/secret-box.js";
export {
  STEP_UP_REQUIRED,
  sessionHashOf,
} from "./security/step-up/gate.js";
// #696 Phase 4c — self-hosted installs: the update agent on the server.
export {
  agentInstallCommand,
  agentUnavailable,
  agentUpgraderTrigger,
} from "./security/upgrader/agent-trigger.js";
export {
  CONVERGE_SETUP_HINT,
  type ConvergeJobEnv,
  convergeTriggerFromEnv,
  UPGRADER_SETUP_HINT,
  type UpgraderExecution,
  type UpgraderTrigger,
  UpgraderTriggerError,
  upgraderTriggerFromEnv,
} from "./security/upgrader/job-trigger.js";
// #1360 — start a site import's crawl (its job; the backstop retries a lost start).
export { startSiteImportJob } from "./site-import/start-import-job.js";
export { emitSnapshot } from "./snapshots/emit.js";
// issue #620 — the Stage flow for one chat or a selection of chats (/edit's
// Stage button, the Open changes overview).
export {
  type StagedChats,
  type StageFailure,
  stageChatSessions,
} from "./stage/stage-chats.js";
export * from "./tokens.js";
export * from "./untrusted/public-data.js";
// #1654 — the visitor AI: the Owner's key actions (Settings → Visitor AI and
// the approval card of propose_set_visitor_ai) and the settings it reads.
export {
  removeVisitorAiKey,
  storeVisitorAiKey,
  type VisitorAiKeyResult,
} from "./visitor-ai/key-actions.js";
