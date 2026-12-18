// SPDX-License-Identifier: MPL-2.0

/**
 * The infrastructure contract version (epic #696).
 *
 * An upgrade has two halves (packages/provisioning/src/upgrade/): the
 * *converge* half changes IAM, service accounts, secrets and other cloud
 * resources the stacks declare; the *app-roll* half only runs migrations and
 * moves the two Cloud Run services onto new images. The app-roll half can run
 * under an identity without IAM-write or secret-create rights (the in-cloud
 * upgrader job), but only while the install's infrastructure already is what
 * the release expects.
 *
 * This number names that expectation. A release that needs a converge step
 * the installs out there have not had yet (a new secret, a new IAM binding, a
 * new service account) bumps it; `cms-provision upgrade` records the version
 * it converged to in install.json, and the upgrader job refuses an app-roll
 * while the recorded version is lower (`needsConverge` in upgrade/converge.ts),
 * sending the operator to the converge path instead.
 *
 * Bump it in the same PR that adds the converge step, never later: a release
 * whose app-roll references infrastructure an install does not have yet fails
 * at roll time, after migrations ran.
 */
export const INFRA_CONTRACT_VERSION = 35;

// History (why each bump happened — an install below a number needs the
// converge that introduced it):
//   1 — epic #696 split: converge vs app-roll.
//   2 — the upgrader job (#696 Phase 2): its service account + scoped
//       grants, the Cloud SQL backup role, its IAM database user, the job,
//       the admin's run-only grant and CAELO_UPGRADER_JOB on the admin.
//   3 — public_role out of cloudsqlsuperuser (#633): the Admin API revoke
//       runs as the operator; migration 0278's role audit refuses an install
//       that has not had it, so the in-cloud upgrader must not get there
//       first.
//   4 — #587: on `gcp`, the admin's custom role for writing the redirects
//       table into the URL map (url-map-redirects-access.ts).
//   5 — #635: the gateway has no cms_admin login. Its GATEWAY_DATABASE_URL /
//       GATEWAY_DATABASE_PASSWORD go, and its SA loses access to the
//       gateway-role-password secret (a retired IAM binding, removed after
//       the roll — the in-cloud upgrader cannot change IAM).
//   6 — #799: the upgrader's custom role `caeloUpgraderOpsList`
//       (`storage.objects.list` on the ops bucket). Every `gcloud storage cp`
//       into the bucket lists it first; without the binding the in-cloud
//       upgrader fails at its state lock, so it must not run before the
//       converge grants it.
//   7 — #845: the gateway refuses to boot without CAELO_TRUSTED_PROXY_HOPS
//       (which X-Forwarded-For entry is the visitor). A plain env var, but
//       the in-cloud upgrader rolls with the env contract of the release it
//       runs from (the installed one), which does not set it — so the new
//       gateway would not start. The operator-identity upgrade runs the new
//       release's contract and sets it.
//   8 — #875: the quality-audit job, its service account, the audit results
//       bucket and their grants, plus CAELO_AUDIT_JOB /
//       CAELO_AUDIT_RESULTS_BUCKET on the admin. The new admin fans every
//       Stage audit out to that job, and the app-roll moves the job's image,
//       so it must exist before an in-cloud upgrader rolls onto it.
//   9 — #819: the converge job (`caelo-<env>-converge`, converge-job-setup.ts)
//       that installs contract-bumping releases from Settings → Updates as
//       the install's caelo-provisioner, its Cloud SQL IAM database login
//       (platform_updater), the admin's start-only grant on it and
//       CAELO_CONVERGE_JOB on the admin. Installed by the last converge an
//       Owner runs by hand; every later one runs from Caelo. The same bump
//       replaces the upgrader's project-wide roles/run.developer (which
//       holds run.jobs.runWithOverrides on the provisioner's jobs) with the
//       custom role caeloUpgraderRun (#883 review). An install without a
//       caelo-provisioner reaches 9 without the job: there is nothing it
//       could run as, so its admin keeps routing cloud-setup releases to
//       the terminal (upgrade/converge.ts, update-route.ts).
//  10 — #806: remote MCP. Two CLI-generated secrets (the Google OAuth client
//       placeholder, the broker's seal key) the gateway's new revision
//       references — a secret volume and a secret env var Cloud Run refuses
//       to deploy without — plus the gateway SA's accessor and the admin
//       SA's version-adder bindings on them, the operator-access role's
//       IAP-settings permissions, and on `gcp` the URL-map routes and the
//       Cloud Armor rule. The in-cloud upgrader can create none of these.
//  11 — #914: the remote-MCP OAuth client becomes the install's Google
//       sign-in client (IAP browser login + programmatic access + broker).
//       Its secret is renamed (`operator-oauth-client`, CLI-generated; the
//       old `mcp-oauth-client` is deleted after the roll), so the gateway's
//       secret volume and env var, the admin's store env var and both
//       services' bindings on it move; the operator-access job's SA gets
//       `secretAccessor` on it (IAP needs the client secret) and the job a
//       new env var; the admin gets CAELO_ADMIN_URL and the project's
//       organisation domain. A new secret, new IAM and a job redeploy —
//       nothing the in-cloud upgrader may do.
//  12 — #914 follow-up (#597 PR): Google applies a custom OAuth client
//       for Cloud Run IAP, and programmatic clients, only at project level
//       or above — the admin's own IAP resource refused them with HTTP 400.
//       The operator-access job now sets them in the project's IAP settings,
//       so its SA gets the new custom role `caeloOperatorAccessIapProject`
//       (`iap.projects.getSettings` / `updateSettings`) on the project. New
//       IAM the in-cloud upgrader cannot grant; without it the new job image
//       fails every Google sign-in sync with 403.
//  13 — #891: the public site's security headers at the edge. On `gcp` the
//       static backend bucket gets the `X-Content-Type-Options: nosniff`
//       custom response header, the live SVG objects get
//       `Content-Disposition: attachment` and Cloud CDN is purged once
//       (static-svg-gcp.ts); aws / azure gain response-header policies /
//       a Front Door rule set (static-security-headers.ts). Backend-bucket,
//       object-metadata and CDN writes the in-cloud upgrader holds no rights
//       for, so the converge applies them.
//  14 — #1217: the capture job (`caelo-<env>-capture`, capture-job-setup.ts)
//       every server-side browser render runs in, its service account, the
//       capture bucket and their grants (job: create under out/ only; admin:
//       object user on the bucket, run-with-overrides on the job, and
//       tokenCreator on its own account to sign the job's URLs), the
//       upgrader's actAs on the job's account, plus CAELO_CAPTURE_JOB /
//       CAELO_CAPTURE_BUCKET / CAELO_MEDIA_BUCKET on the admin. The new admin
//       runs no browser itself on GCP and the app-roll moves the job's image,
//       so it must exist before an in-cloud upgrader rolls onto it.
//  15 — #1338: verify-full TLS to Cloud SQL. The instance moves to the
//       shared server CA (a patch plus a server-certificate rotation) and
//       refuses plaintext, a private Cloud DNS zone resolves its DNS name in
//       the VPC, and the services dial that name (cloudsql-tls.ts). The new
//       images refuse any database URL weaker than verify-full, and the
//       in-cloud upgrader may neither patch the instance nor create a DNS
//       zone, so it must not roll an install onto them first.
//  16 — #1328: the MCP-Auth-Proxy, remote MCP's broker as a service of its
//       own (no database, its own image). Its service account with
//       secretAccessor on exactly the Google sign-in client and the seal
//       key, and the upgrader's actAs on it. On `gcp-firebase` the visitor
//       gateway moves to a new Cloud Run service (`caelo-<env>-data-gateway`,
//       public invoker, the admin's run.viewer for the Firebase rewrite) and
//       the old `gateway` service, whose run.app URL every connector holds
//       (E13 a), becomes the proxy: new image, new account, no VPC, no
//       database env. On `gcp` the proxy is a new service behind its own
//       serverless NEG, backend service and Cloud Armor policy (the MCP rule
//       moves there) and the URL map sends the MCP paths to it. New
//       services, accounts, IAM and load-balancer resources — none of which
//       the in-cloud upgrader may create, and the app-roll rolls three
//       services from now on.
//  17 — #1329: staging's own database. The Cloud SQL database
//       `cms_public_staging`, the Admin API user `public_staging_role` (its
//       password the new CLI-generated secret `public-staging-role-password`)
//       and its membership revoke; the admin's PUBLIC_STAGING_ADMIN_DATABASE_URL
//       and the gateway's CAELO_GATEWAY_ENVIRONMENT. The in-cloud upgrader
//       may create no database, user or secret, and the new admin and
//       gateway refuse to start without them. Additive only (converge
//       release 1 of the gateway hardening): nothing is served from the
//       staging database yet, so rolling back stays harmless.
//  18 — #1140: the scheduler tick (scheduler-setup.ts). Its service account
//       (token creator on itself, workflows.invoker, logWriter, IAP access to
//       the admin), the Cloud Workflows workflow that signs its IAP JWT and
//       calls the admin's /api/internal/scheduler/tick, the one Cloud
//       Scheduler job that starts it every schedulerIntervalMinutes, the
//       operator-access job's CAELO_OPERATOR_ACCESS_IAP_SERVICE_ACCOUNTS (so
//       its sync keeps the account on IAP) and CAELO_SCHEDULER_SERVICE_ACCOUNT
//       on the admin. The new admin runs its periodic work and plugin workers
//       only on that tick, so an in-cloud upgrader must not roll an install
//       onto it before the tick exists.
//  19 — the scheduler workflow's tick is a JSON POST. Without a content type
//       SvelteKit refused every tick of contract 18 with 403, so no periodic
//       work ran. The workflow source is only deployed by a converge.
//  20 — #1330/#1331: the staging gateway (converge release 2 of the gateway
//       hardening). Its service account (secretAccessor on
//       public-staging-role-password only, log/metric writer), its Cloud Run
//       service `caelo-<env>-staging-gateway` (the gateway's image,
//       CAELO_GATEWAY_ENVIRONMENT=staging, allUsers invoker: the gate is its
//       own), object viewer on the staging bucket — on gcp-firebase a new
//       private bucket, which the admin may write (CAELO_STAGING_BUCKET) —
//       and its edge: on gcp-firebase a second Hosting site with one `**`
//       rewrite and the staging host as its custom domain, the old Cloud Run
//       domain mapping deleted; on gcp a serverless NEG, backend service,
//       managed certificate and URL-map host rule. The live gateway loses
//       CAELO_STAGING_GATE_SECRET (the gate key reaches the staging gateway
//       through the staging projection) and the MCP-Auth-Proxy its interim
//       forwarder. New service, account, bucket, IAM and edge resources the
//       in-cloud upgrader may not create, and the app-roll rolls four
//       services from now on.
//  21 — #1463 and the plain-gcp repairs. The app-roll now brings the gateways
//       to the connection budget (max instances, CAELO_DB_PUBLIC_POOL_MAX),
//       but an in-cloud upgrader rolls with the code of the release it runs
//       from, so without this bump an install would keep 100 gateway
//       instances until the update after next; the converge job runs the
//       target release's code. On `gcp` the gateway also gets its allUsers
//       run.invoker (the stack never declared it, so every /api/ call
//       answered Cloud Run's 403) and the CLI-owned backends created with
//       the `https` port name get `http` and their NEG: IAM and
//       load-balancer writes the in-cloud upgrader may not make.
//  22 — #1339: on `gcp` the gateway's Cloud Armor policy gets per-path
//       rules (gateway-edge.ts): a tighter ban on the auth plugin's
//       credential operations, a captcha throttle, the general ban limited
//       to /api/ paths (it banned staging reviewers, whose pages share the
//       policy since #1330) and the OWASP packs at sensitivity 1. Policy
//       writes the in-cloud upgrader holds no compute rights for, so the
//       converge applies them (gateway-armor.ts). Other providers have
//       nothing to converge for it.
//  23 — #1454: on `gcp` the admin writes a build's page headers (CSP and the
//       rest) to the static backend bucket at Publish live, so its
//       `caeloUrlMapRedirects` role gains `compute.backendBuckets.get` and
//       `.update`, a custom-role change the in-cloud upgrader may not make.
//       Other providers have nothing to converge for it.
//  24 — #1454 follow-up: those two were not enough. Compute checks the
//       Cloud Storage bucket a backend bucket references as the caller on
//       every patch, so the patch's operation ended in
//       `GCS_BUCKET_ACCESS_DENIED` (a v0.12.1 install). The admin's run SA
//       gets `roles/storage.bucketViewer` (`storage.buckets.get`) on the
//       static bucket only, an IAM binding the in-cloud upgrader may not
//       make (stack-contract.ts `admin-static-bucket-read`). Other providers
//       have nothing to converge for it.
//  25 — #1359: the quality-audit runner (reporting-job-setup.ts), the job a
//       Stage's whole audit runs in instead of the admin's process. Its
//       service account (token creator on itself, logWriter, IAP access to
//       the admin, object viewer on the staging and audit-results buckets,
//       run-with-overrides and viewer on the Lighthouse job), the job
//       `caelo-<env>-audit-run`, the admin's run-with-overrides and viewer
//       on it, the upgrader's actAs on its account, the operator-access
//       job's CAELO_OPERATOR_ACCESS_IAP_SERVICE_ACCOUNTS (so its sync keeps
//       the account on IAP) and CAELO_AUDIT_RUNNER_JOB /
//       CAELO_AUDIT_RUNNER_SERVICE_ACCOUNT on the admin. The new admin
//       starts every Stage audit on that job and the app-roll moves its
//       image, so an in-cloud upgrader must not roll an install onto it
//       before it exists.
//  26 — #1360: the site-import crawler (reporting-job-setup.ts), the job a
//       site import's crawl runs in instead of the admin's process. Its
//       service account (token creator on itself, logWriter, IAP access to
//       the admin; no bucket, no other job: the admin renders every page),
//       the job `caelo-<env>-import`, the admin's run-with-overrides and
//       viewer on it, the upgrader's actAs on its account, the account in
//       the operator-access job's CAELO_OPERATOR_ACCESS_IAP_SERVICE_ACCOUNTS
//       and CAELO_IMPORT_CRAWL_JOB / CAELO_IMPORT_CRAWL_SERVICE_ACCOUNT on
//       the admin. The new admin starts every crawl on that job and the
//       app-roll moves its image, so an in-cloud upgrader must not roll an
//       install onto it before it exists.
//  30 — #1654: the visitor AI's keys. Two CLI-generated secrets,
//       `visitor-ai-key` (live) and `visitor-ai-staging-key` (staging), each
//       created as `{}` (no key); the admin's run SA holds
//       secretVersionAdder on both (stack-contract.ts GCP_COMMON: it adds a
//       key the Owner pasted or removes one, never reads one); the live
//       gateway's SA holds secretAccessor on `visitor-ai-key` only and
//       mounts it at /secrets/visitor-ai/key.json, the staging gateway's on
//       `visitor-ai-staging-key` only, at the same path
//       (SERVICE_SECRET_FILES); CAELO_VISITOR_AI_KEY_FILE on both gateways,
//       CAELO_VISITOR_AI_KEY_STORE / CAELO_VISITOR_AI_STAGING_KEY_STORE on
//       the admin. The new gateways mount the secret and the new admin
//       writes to it, so an in-cloud upgrader must not roll an install onto
//       them before the secrets exist (Cloud Run refuses a revision whose
//       secret volume has no version).
//  29 — epic #1644 (#1648, #1649): plugin collections (a site search's
//       index). The two private collection stores (collections-setup.ts,
//       `coll-staging` / `coll-live`) with the admin's objectAdmin on both,
//       the live gateway's objectViewer on live and the staging gateway's on
//       staging; the collection index job (reporting-job-setup.ts,
//       `caelo-<env>-index`: its own account with the shared grants plus
//       read + create on the staging store), the admin's run-with-overrides
//       and viewer on it, the upgrader's actAs on its account and the
//       account in the operator-access job's IAP list; the env
//       CAELO_COLLECTIONS_STAGING_STORE / CAELO_COLLECTIONS_LIVE_STORE /
//       CAELO_COLLECTION_INDEX_JOB / CAELO_COLLECTION_INDEX_SERVICE_ACCOUNT on
//       the admin and each gateway's own store; both gateways at 1 GiB; the
//       `caelo-<env>-visitor-queries` exclusion on `_Default` (and the gcp
//       edge log sink); on gcp Cloud CDN on the gateway backend and the
//       collection-read throttle in its Cloud Armor policy. The new gateways
//       read their store and the new admin starts the index job, so an
//       in-cloud upgrader must not roll an install onto them before they
//       exist.
//  28 — #1596: the upgrader's actAs on the staging gateway's account. The
//       app-roll rolls the staging gateway since v0.12.0 (#1330), but the
//       setup never granted it, so every in-product app-roll on an install
//       with a staging gateway failed at that service and rolled back. No
//       new resource: the bump makes every install take its next release
//       through the converge job, which runs the setup that now grants it,
//       so app-roll updates work again after that one converge.
//  27 — #1574: the build carrier (reporting-job-setup.ts), the job whose one
//       report holds the admin request a Stage, Publish live or production
//       build runs in when nobody else waits for it (an agent's Stage, a
//       button whose tab closed), so the admin can run on request-billed
//       CPU (#1361). Its service account (token creator on itself,
//       logWriter, IAP access to the admin; nothing else: the build stays
//       in the admin), the job `caelo-<env>-build`, the admin's
//       run-with-overrides and viewer on it, the upgrader's actAs on its
//       account, the account in the operator-access job's
//       CAELO_OPERATOR_ACCESS_IAP_SERVICE_ACCOUNTS and
//       CAELO_BUILD_CARRIER_JOB / CAELO_BUILD_CARRIER_SERVICE_ACCOUNT on the
//       admin. The new admin starts those builds on that job and the
//       app-roll moves its image, so an in-cloud upgrader must not roll an
//       install onto it before it exists.
//  31 — #1764: job widths follow the project's Cloud Run CPU quota. The
//       admin's run SA gets roles/serviceusage.serviceUsageViewer on the
//       project (read-only: enabled services and quotas), because the new
//       admin reads the regional CPU quota at every job start and sizes the
//       quality check's Lighthouse runs and a search index's tasks from it;
//       without the grant every Stage audit fails to start. The quality-
//       audit job loses its fixed parallelism of 15 (`--parallelism=0`) and
//       the collection index job's task timeout grows to 6 hours. IAM and
//       job writes the in-cloud upgrader may not make.
//  32 — #1776: the job capacity ledger. A plugin's batch names the machine
//       one task needs (plugin-sdk BATCH_SIZES), so the plugin batch job gets
//       two siblings, `caelo-<env>-plugin-batch-m` (2 vCPU, 4 GiB) and
//       `-l` (4 vCPU, 16 GiB): the same account, env and grants, the
//       admin's start-only rights on each, and their names in the admin's
//       env (CAELO_PLUGIN_BATCH_JOB_M / _L). Job creation the in-cloud
//       upgrader may not do; without them a batch of size M or L is given
//       up with the step.
//  33 — #1896: the gateways' mail keys, for the mails a visitor triggers,
//       which each gateway sends itself. Two CLI-generated secrets,
//       `gateway-mail-key` (live) and `gateway-mail-staging-key` (staging),
//       each created as `{}` (no key); the admin's run SA holds
//       secretVersionAdder on both (stack-contract.ts GCP_COMMON: it adds a
//       send-only key the Owner stored or removes one, never reads one); the
//       live gateway's SA holds secretAccessor on `gateway-mail-key` only and
//       mounts it at /secrets/gateway-mail/key.json, the staging gateway's on
//       `gateway-mail-staging-key` only, at the same path
//       (SERVICE_SECRET_FILES); CAELO_GATEWAY_MAIL_KEY_FILE on both gateways,
//       CAELO_GATEWAY_MAIL_KEY_STORE / CAELO_GATEWAY_MAIL_STAGING_KEY_STORE
//       on the admin. The new gateways mount the secret and the new admin
//       writes to it, so an in-cloud upgrader must not roll an install onto
//       them before the secrets exist (Cloud Run refuses a revision whose
//       secret volume has no version). AWS and Azure have no store until
//       #749 / #750.
//  34 — epic #1872: the render job (`caelo-<env>-render`,
//       render-job-setup.ts) whose tasks render a Stage's pages, its service
//       account, the pipeline bucket (`<project>-caelo-<env>-pipeline`:
//       private, in the install's region, objects under `runs/` deleted
//       after a day) and their grants (job: object viewer on the bucket and
//       object creator under `runs/<run>/out/` only; admin: object user on
//       the bucket, run-with-overrides and viewer on the job), the
//       upgrader's actAs on the job's account, the job's egress (all of it
//       through the admin's subnet, where it reaches Google's APIs only: a
//       check of Private Google Access and of no Cloud NAT, and the VPC
//       firewall rule `caelo-<env>-render-deny-private`, render-job-egress.ts),
//       plus CAELO_RENDER_JOB / CAELO_PIPELINE_BUCKET on the admin. The new admin keeps a Stage's
//       run objects in that bucket and renders large Stages in the job, and
//       the app-roll moves the job's image, so both must exist before an
//       in-cloud upgrader rolls onto it. AWS and Azure have no render task
//       until #749 / #750: their admin renders a Stage itself.
//  35 — epic #1872 (the 0.12.38-rc.1 cloud test): the custom role
//       `caeloRenderTasksList` (`run.tasks.list` only) on the project for the
//       admin's run SA (render-job-setup.ts RENDER_TASKS_LIST_ROLE). Cloud
//       Run refused the list of a render execution's tasks to the job-level
//       `roles/run.viewer` of contract 34, so every failed shard was told as
//       "the tasks could not be read". A bump, not a change of 34: rc.1
//       shipped 34, and an install converged to it lacks the grant. The new
//       admin works without it (the old message), so an app-roll onto it is
//       safe; the converge adds the grant.
//
// #1029 is deliberately NOT a bump. The upgrader job's stage 1 moves the job
// onto the target's ops image with rights it has held on itself since
// contract 9 (`run.jobs.update`, `run.jobs.run`, `actAs` on its own account),
// so no install needs a converge for it. It also ends the first reason of
// bump 21: once an install's job carries #1029, an app-roll runs the target
// release's code, and "the upgrader rolls with old code" is no reason to bump.

/**
 * What each contract version adds, in operator terms — the upgrader's
 * refusal names the steps an install is missing. Keep one entry per version
 * (the history above says why each bump happened).
 */
export const INFRA_CONTRACT_STEPS: Readonly<Record<number, string>> = {
  1: "the converge/app-roll split",
  2: "the in-cloud upgrader job and its scoped permissions",
  3: "public_role out of the Cloud SQL superuser group (#633)",
  4: "the admin's permission to serve redirects from the load balancer (#587)",
  5: "the gateway's cms_admin login removed from its env and IAM (#635)",
  6: "the upgrader's permission to list its ops bucket (#799)",
  7: "the gateway's trusted proxy hop count, CAELO_TRUSTED_PROXY_HOPS (#845)",
  8: "the quality-audit job, its service account, results bucket and grants (#875)",
  9: "the converge job that installs cloud-setup changes from Settings → Updates, and a narrower Cloud Run role for the upgrader (#819)",
  10: "remote MCP: the OAuth client and seal-key secrets, their IAM, the gateway's secret file and timeout, IAP programmatic-client sync and the load-balancer rules (#806)",
  11: "Google sign-in: the renamed sign-in client secret, its IAM and mounts, the operator-access job's read access to it, and the admin's URL and organisation domain (#914)",
  12: "Google sign-in at project level: the operator-access job's permission to set the sign-in client in the project's IAP settings (#914)",
  13: "the public site's security headers at the edge: nosniff on every file, uploaded SVGs no longer run as documents on the site's origin, and a one-time CDN purge (#891)",
  14: "the capture job that takes server-side screenshots outside the admin, its service account, bucket and grants (#1217)",
  15: "verified TLS to the database: Cloud SQL's shared server CA, encrypted connections only, and a private DNS name the services dial (#1338)",
  16: "the MCP sign-in service as its own Cloud Run service with its own account (no database access), the visitor gateway as its own service on Firebase installs, and on Google Cloud load-balancer installs the sign-in service's backend and Cloud Armor rule (#1328)",
  17: "the staging site's own database and its gateway login, kept apart from the live data (#1329)",
  18: "the scheduler tick that runs the admin's periodic work and plugin workers every few minutes: its service account, workflow and Cloud Scheduler job, and its IAP access (#1140)",
  19: "the scheduler tick sent as a JSON request, because the admin refused every tick before (#1140)",
  20: "the staging gateway that serves the staged site behind the staging gate on every address: its service, service account and grants, the private staging bucket, and the staging host's own route (a second Firebase Hosting site, or a host rule and certificate on the load balancer); the live gateway no longer holds the staging gate key (#1330, #1331)",
  21: "the gateways' scale-out and connection pool kept inside the database connection budget, and on Google Cloud load-balancer installs the gateway open to visitors and the sign-in and staging routes repaired (#1463)",
  22: "per-path Cloud Armor rules for the visitor and staging gateways on Google Cloud load-balancer installs: a tighter ban on sign-up, login and password reset, a captcha throttle, the general ban only on the visitor API, and fewer false positives from the OWASP rules (#1339)",
  23: "the admin's permission on Google Cloud load-balancer installs to set the site's security headers on the static backend bucket at Publish live (#1454)",
  24: "the admin's permission on Google Cloud load-balancer installs to read the static bucket's settings, without which Publish live could not set the site's security headers (#1454)",
  25: "the quality-audit runner: a job of its own that runs each Stage's quality audit and reports the result to the admin, its service account and grants (#1359)",
  26: "the site-import crawler: a job of its own that crawls each site import and reports every page to the admin, its service account and grants (#1360)",
  27: "the build carrier: a job of its own that holds the request a Stage, Publish live or production build runs in when nobody else waits for it, its service account and grants (#1574)",
  28: "the upgrader's right to run the staging gateway as its service account, so updates from Settings → Updates roll every service (#1596)",
  29: "plugin collections such as a site search: two private storage buckets for the staging and the live index, a job of its own that builds a Stage's index, each gateway's read access to its own index only and more memory for it, search answers cached at the edge, and visitors' search queries kept out of the logs (#1644)",
  30: "the visitor AI's own keys: one secret for the live site and one for staging, which the admin can store a key in but never read, each mounted only in its own gateway (#1654)",
  31: "the admin's read of the project's Cloud Run CPU quota, which sizes the quality check and search index jobs, and those jobs without a fixed width (#1764)",
  32: "two larger machines for plugin batch jobs (2 vCPU and 4 vCPU), which a plugin's batch may name, under the same account and grants as the plugin batch job (#1776)",
  33: "the gateway mail keys: one secret per environment, readable only by that environment's gateway; the admin can only add versions (#1896)",
  34: "the render job whose tasks render a large Stage's pages outside the admin, its service account, the private pipeline bucket they exchange a Stage's objects through, their grants, and a firewall rule that keeps the job's traffic to Google's APIs (#1872)",
  35: "the admin's permission to list the tasks of a Stage's render job, so a failed Stage names the task, its log and its exit code (#1872)",
};

/**
 * The steps an install at contract `installed` lacks for `target`, oldest
 * first. A release newer than this code can carry versions it does not know
 * (the upgrader reads the NEW release's manifest); those are named by number.
 *
 * @example
 *   pendingInfraSteps(2, 4)
 *   // → ["public_role out of the Cloud SQL superuser group (#633)",
 *   //    "the admin's permission to serve redirects from the load balancer (#587)"]
 */
export function pendingInfraSteps(installed: number, target: number): string[] {
  const steps: string[] = [];
  for (let v = Math.max(installed, 0) + 1; v <= target; v += 1) {
    steps.push(INFRA_CONTRACT_STEPS[v] ?? `infrastructure step ${v} (see that release's notes)`);
  }
  return steps;
}

/** {@link pendingInfraSteps} as one sentence fragment for messages. */
export function infraStepsText(installed: number, target: number): string {
  return pendingInfraSteps(installed, target).join("; ");
}
