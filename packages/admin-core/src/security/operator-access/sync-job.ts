// SPDX-License-Identifier: MPL-2.0

/**
 * The operator-access sync job — `bun --bun
 * /app/packages/admin-core/src/security/operator-access/sync-job.ts`, run as
 * a Cloud Run job from the admin image with its OWN service account
 * (packages/provisioning/src/operator-access.ts sets it up).
 *
 * It is the only principal allowed to change who passes the admin's Google
 * IAP gate and who may sign as `caelo-mcp`. Each run:
 *
 *   1. reads the emails that should have access (non-deleted users with a
 *      role) through `users.operator_access_members`, connecting with Cloud
 *      SQL IAM database authentication as a member of the read-only
 *      `operator_access_reader` role (no password, cannot write);
 *   2. makes `roles/iap.httpsResourceAccessor` on the admin's IAP resource
 *      and `roles/iam.serviceAccountTokenCreator` on `caelo-mcp` hold EXACTLY
 *      those `user:` members plus the static members the provisioner
 *      configured (the install's IAP allowlist, and `caelo-mcp` itself on
 *      IAP) — everything else on those two roles is removed and logged; a
 *      member Google has no account for is left out and logged as an error
 *      (google-iam.ts), so it cannot block the rest of the write;
 *   3. #914 — with a Google sign-in client configured in Caelo, makes the
 *      PROJECT's IAP `oauthSettings` (browser sign-in client + its secret +
 *      `programmaticClients`) use EXACTLY that client (ID read through
 *      `operator_oauth.client_for_sync`, secret from Secret Manager) and
 *      keeps the admin's IAP resource free of a client of its own that
 *      would override the project's (iap-settings.ts says why the project
 *      level); a client it cannot read leaves the settings unchanged, never
 *      cleared — and so does a client Google says lacks IAP's redirect URI
 *      (#967: applying it would lock everyone out with IAP error code 9;
 *      the problem is reported). With NO client configured it takes out
 *      only the client the Owner removed under Settings → Google sign-in
 *      and leaves any other client alone: one set in Google directly is how
 *      an Owner outside the project's organisation reaches the admin, and
 *      clearing it every hour locked them out of the page that would set it
 *      up. The run reports that client, and the page offers to take it over.
 *      Once IAP no longer holds the removed client, the job drops the record
 *      of that removal (`operator_oauth.removal_applied`, its second write);
 *   4. #970 — records a report of the run (`users.record_operator_access_run`:
 *      which members Google refused, how many other errors, any sign-in
 *      client problem) so /settings/users can name the refused users;
 *   5. exits non-zero when anything other than refused members failed, so
 *      the execution shows as failed to the admin (gcp-job-trigger.ts) and
 *      in Cloud Run. A run whose only problem is refused members exits 0
 *      ("done with warnings", run-report.ts).
 *
 * The job's database role may make two writes: the report (migration 0341:
 * INSERT on `operator_access_sync_runs` and its audit rows) and dropping an
 * applied removal (migration 0960: DELETE on `operator_oauth_removed_client`).
 *
 *
 * Its whole input is the database and the env the provisioner set on the
 * job: the admin may start it but holds no `run.jobs.runWithOverrides`, so
 * it cannot pass arguments or env of its own.
 */

import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { cloudSqlIamDatabaseUrls, iapRedirectUri } from "@caelo-cms/shared";
import { SYSTEM_ACTOR_ID } from "../../audit.js";
import {
  operatorOAuthClientForSyncOp,
  operatorOAuthRemovalAppliedOp,
} from "../../ops/security/operator_oauth.js";
import { operatorAccessMembersOp, recordOperatorAccessRunOp } from "../../ops/user_access.js";
import {
  oauthClientConsoleUrl,
  type PreflightDeps,
  probeRedirectUri,
  redirectUriLine,
} from "../google-sign-in/preflight.js";
import {
  defaultGoogleDeps,
  type GoogleDeps,
  googleCall,
  type ResourceReconciled,
  reconcileResourceRole,
} from "./google-iam.js";
import { desiredMembers, parseStaticMembers } from "./iam-policy.js";
import {
  type DesiredOAuthClient,
  iapProjectResourceUrl,
  type OAuthSettingsReconciled,
  reconcileOAuthSettings,
  removeOAuthClient,
} from "./iap-settings.js";
import {
  classifySyncRun,
  refusedEmail,
  type SyncRunOutcome,
  type SyncRunReport,
} from "./run-report.js";

export const IAP_ACCESSOR_ROLE = "roles/iap.httpsResourceAccessor";
export const TOKEN_CREATOR_ROLE = "roles/iam.serviceAccountTokenCreator";

export interface SyncJobConfig {
  /** `cloud_run-<region>/services/<svc>` (gcp-firebase) or `compute/services/<backend>` (gcp). */
  readonly iapWebPath: string;
  readonly mcpServiceAccount: string;
  /** Comma-separated; see iam-policy.ts parseStaticMembers. */
  readonly staticMembers: string;
  /** Cloud SQL private IP. */
  readonly databaseHost: string;
  /**
   * Comma-separated service accounts that keep token-creator on caelo-mcp
   * besides the users (the upgrader job, #696); empty on installs without one.
   */
  readonly mcpSigners: string;
  /**
   * #1140 — comma-separated service-account emails that keep IAP access to
   * the admin besides caelo-mcp (the scheduler tick's account); empty on
   * installs without one.
   */
  readonly iapServiceAccounts: string;
  /**
   * #914 — `projects/<p>/secrets/<id>` of the Google sign-in client
   * (`caelo-<env>-operator-oauth-client`); the job may read only this secret.
   */
  readonly oauthClientSecret: string;
}

/** Read the job's config from its env; throws naming every missing variable. */
export function configFromEnv(env: Record<string, string | undefined>): SyncJobConfig {
  const required = {
    iapWebPath: "CAELO_OPERATOR_ACCESS_IAP_WEB",
    mcpServiceAccount: "CAELO_MCP_IAP_SERVICE_ACCOUNT",
    staticMembers: "CAELO_OPERATOR_ACCESS_STATIC_MEMBERS",
    databaseHost: "CAELO_OPERATOR_ACCESS_DB_HOST",
    oauthClientSecret: "CAELO_OPERATOR_OAUTH_CLIENT_SECRET",
  } as const;
  const missing = Object.values(required).filter((name) => !env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(
      `operator-access sync job: missing env ${missing.join(", ")} — the job is set up by \`cms-provision upgrade\`.`,
    );
  }
  const get = (name: string) => (env[name] ?? "").trim();
  return {
    iapWebPath: get(required.iapWebPath),
    mcpServiceAccount: get(required.mcpServiceAccount),
    staticMembers: get(required.staticMembers),
    databaseHost: get(required.databaseHost),
    oauthClientSecret: get(required.oauthClientSecret),
    // Optional: jobs set up before the upgrader existed do not carry it.
    mcpSigners: get("CAELO_OPERATOR_ACCESS_MCP_SIGNERS"),
    // Optional: jobs set up before the scheduler tick (#1140) do not carry it.
    iapServiceAccounts: get("CAELO_OPERATOR_ACCESS_IAP_SERVICE_ACCOUNTS"),
  };
}

/** One Cloud Logging entry (structured JSON on stdout). */
export interface LogEntry {
  readonly severity: "INFO" | "WARNING" | "ERROR";
  readonly message: string;
  readonly [field: string]: unknown;
}

/** A client the Owner removed in Caelo and the job has yet to take out of IAP. */
export interface RemovedOAuthClient {
  readonly clientId: string;
  /** When it was removed, as the database wrote it: names this removal exactly. */
  readonly removedAt: string;
}

/**
 * What Caelo's database says about the Google sign-in client
 * (`operator_oauth.client_for_sync`): the one configured, or the one the
 * Owner removed. Never both.
 */
export interface OAuthClientIntent {
  /** The configured client's ID, null when none is set. */
  readonly clientId: string | null;
  /** The client removed under Settings → Google sign-in, null when none is on record. */
  readonly removed: RemovedOAuthClient | null;
}

export interface SyncDeps {
  readonly google: GoogleDeps;
  readonly readEmails: () => Promise<string[]>;
  /** #914 — the Google sign-in client Caelo has configured, or removed. */
  readonly readOAuthClient: () => Promise<OAuthClientIntent>;
  /**
   * #1827 — IAP no longer holds the removed client: drop the record of that
   * removal (`operator_oauth.removal_applied`).
   */
  readonly removalApplied: (removed: RemovedOAuthClient) => Promise<void>;
  /** #914 — the sign-in client as stored in Secret Manager (read only when an ID is set). */
  readonly readOAuthClientFile: () => Promise<OAuthClientFile>;
  /** #967 — Google's public OAuth endpoints, to check IAP's redirect URI before applying a client. */
  readonly oauthProbe: PreflightDeps;
  readonly log: (entry: LogEntry) => void;
}

export interface SyncReport {
  /** True unless something other than refused members failed. */
  readonly ok: boolean;
  /** #970 — succeeded / succeeded_with_warnings (refused members only) / failed. */
  readonly outcome: SyncRunOutcome;
  /** #970 — emails Google has no account for; granted to nobody. */
  readonly refusedMembers: readonly string[];
  /** Errors other than refused members. */
  readonly errorCount: number;
  /** #967 — why the Google sign-in client was not applied, with the fix. */
  readonly signInClientProblem: string | null;
  /**
   * The OAuth client Google IAP signs people in with although Caelo has none
   * configured: set in Google directly and left as it is. Null when there is none.
   */
  readonly unmanagedSignInClientId: string | null;
  readonly iap?: ResourceReconciled;
  readonly mcp?: ResourceReconciled;
  /** #914 — the project-level `oauthSettings` (the Google sign-in client). */
  readonly oauthSettings?: OAuthSettingsReconciled;
  /** #914 — the admin IAP resource's own `oauthSettings`, kept empty so the project's apply. */
  readonly resourceOAuthOverride?: OAuthSettingsReconciled;
}

/** One reconcile pass over both managed bindings. Never throws. */
export async function runSync(config: SyncJobConfig, deps: SyncDeps): Promise<SyncReport> {
  let errorCount = 0;
  const refused = new Set<string>();
  const signInClient: { problem: string | null; unmanaged: string | null } = {
    problem: null,
    unmanaged: null,
  };
  const report = (parts: Partial<SyncReport> = {}): SyncReport => {
    const refusedMembers = [...refused].sort();
    const outcome = classifySyncRun({ refusedMembers, errorCount });
    return {
      ...parts,
      ok: outcome !== "failed",
      outcome,
      refusedMembers,
      errorCount,
      signInClientProblem: signInClient.problem,
      unmanagedSignInClientId: signInClient.unmanaged,
    };
  };
  const { members: staticMembers, rejected: rejectedStatic } = parseStaticMembers(
    config.staticMembers,
  );
  const { members: mcpSigners, rejected: rejectedSigners } = parseStaticMembers(config.mcpSigners);
  // Emails only: each one can become a `serviceAccount:` member and nothing else.
  const { members: iapServiceAccounts, rejected: rejectedIapAccounts } = parseStaticMembers(
    config.iapServiceAccounts
      .split(",")
      .map((e) => e.trim())
      .filter(Boolean)
      .map((e) => `serviceAccount:${e}`)
      .join(","),
  );
  const rejected = [...rejectedStatic, ...rejectedSigners, ...rejectedIapAccounts];
  for (const entry of rejected) {
    errorCount += 1;
    deps.log({
      severity: "ERROR",
      message: `static member "${entry}" ignored: only user:, group: and serviceAccount: principals are ever granted`,
    });
  }

  let emails: string[];
  try {
    emails = await deps.readEmails();
  } catch (e) {
    deps.log({
      severity: "ERROR",
      message: `could not read the user list: ${e instanceof Error ? e.message : String(e)}`,
    });
    errorCount += 1;
    return report();
  }
  const { members, invalidEmails } = desiredMembers(emails, staticMembers);
  for (const email of invalidEmails) {
    deps.log({
      severity: "WARNING",
      message: `user email "${email}" is not a valid Google account address; not granted`,
    });
  }

  const apply = async (
    what: string,
    resourceUrl: string,
    role: string,
    desired: ReadonlySet<string>,
    read: { body?: unknown; query?: string },
  ): Promise<ResourceReconciled | undefined> => {
    try {
      const r = await reconcileResourceRole(deps.google, resourceUrl, role, desired, read);
      // Everyone else was still brought in line. A refused user is a
      // warning, not a failure (#970): the report names them and the admin
      // shows them with Delete / Change email.
      for (const member of r.unknownPrincipals) {
        const email = refusedEmail(member);
        if (email) refused.add(email);
        else errorCount += 1;
        deps.log({
          severity: "ERROR",
          message: `could not grant ${role} to ${member} on ${what}: Google has no account with that address — the Caelo user cannot sign in. In /settings/users delete the user and create them again with the address of their Google account; every other member was updated`,
          member,
          role,
        });
      }
      for (const member of r.added) {
        deps.log({
          severity: "INFO",
          message: `granted ${role} to ${member} on ${what}`,
          member,
          role,
        });
      }
      for (const m of r.removed) {
        deps.log({
          severity: "WARNING",
          message: `REMOVED ${m.member} from ${role} on ${what}${m.condition ? " (conditional binding)" : ""} — not on the Caelo user list or the install's allowlist`,
          member: m.member,
          role,
          ...(m.condition ? { condition: m.condition } : {}),
        });
      }
      if (!r.next) deps.log({ severity: "INFO", message: `${role} on ${what} already up to date` });
      return r;
    } catch (e) {
      errorCount += 1;
      deps.log({
        severity: "ERROR",
        message: `could not update ${role} on ${what}: ${e instanceof Error ? e.message : String(e)}`,
      });
      return undefined;
    }
  };

  let projectNumber: string;
  try {
    projectNumber = (await deps.google.metadata("project/numeric-project-id")).trim();
  } catch (e) {
    deps.log({
      severity: "ERROR",
      message: `metadata server: ${e instanceof Error ? e.message : String(e)}`,
    });
    errorCount += 1;
    return report();
  }
  // IAP resource names use the project NUMBER
  // (cloud.google.com/iap/docs/managing-access#resources_and_permissions).
  const iapResourceUrl = `https://iap.googleapis.com/v1/projects/${projectNumber}/iap_web/${config.iapWebPath}`;
  const iap = await apply(
    "the admin's IAP resource",
    iapResourceUrl,
    IAP_ACCESSOR_ROLE,
    new Set([...members, `serviceAccount:${config.mcpServiceAccount}`, ...iapServiceAccounts]),
    { body: { options: { requestedPolicyVersion: 3 } } },
  );
  const mcp = await apply(
    `the MCP service account ${config.mcpServiceAccount}`,
    `https://iam.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(config.mcpServiceAccount)}`,
    TOKEN_CREATOR_ROLE,
    new Set([...members, ...mcpSigners]),
    { query: "?options.requestedPolicyVersion=3" },
  );
  const oauth = await syncOAuthSettings(
    deps,
    iapProjectResourceUrl(projectNumber),
    // The secret's resource name carries the project id the console links need.
    /^projects\/([^/]+)\//.exec(config.oauthClientSecret)?.[1] ?? projectNumber,
    (problem) => {
      signInClient.problem = problem;
    },
  );
  const oauthSettings = oauth?.settings;
  // Only once the project holds the right client: clearing the resource's
  // own client first could leave IAP on the wrong one in between. Without a
  // configured client the resource keeps a client Caelo did not set, like
  // the project does.
  const resourceOAuthOverride = !oauth
    ? undefined
    : oauth.intent.clientId
      ? await clearResourceOAuthOverride(deps, iapResourceUrl)
      : await removeCaeloClient(
          deps,
          iapResourceUrl,
          RESOURCE_OAUTH_SETTINGS,
          oauth.intent.removed?.clientId ?? null,
        );
  // Each undefined step logged its own ERROR (a failed `apply` counted itself).
  if (!oauthSettings) errorCount += 1;
  if (oauthSettings && !resourceOAuthOverride) errorCount += 1;
  if (oauth && !oauth.intent.clientId) {
    const { removed } = oauth.intent;
    // Both levels are free of the removed client: the removal is done, and
    // its record goes. Kept while a level could not be read or updated, so
    // the next run tries again.
    if (removed && resourceOAuthOverride) {
      try {
        await deps.removalApplied(removed);
      } catch (e) {
        errorCount += 1;
        deps.log({
          severity: "ERROR",
          message: `took ${removed.clientId} out of Google IAP but could not drop the record of its removal: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    }
    // The resource's own client wins over the project's in IAP's hierarchy,
    // so that is the one people sign in with when both are set.
    const unmanaged = resourceOAuthOverride?.after.clientId ?? oauth.settings.after.clientId;
    if (unmanaged) {
      signInClient.unmanaged = unmanaged;
      deps.log({
        severity: "WARNING",
        message: `Google IAP signs people in with the OAuth client ${unmanaged}, which was set in Google directly and is not set up in Caelo. Left as it is. Next step: enter this client under Settings → Google sign-in, or run \`cms-provision google-sign-in\`, so Caelo keeps it in place and remote MCP can use it.`,
        clientId: unmanaged,
      });
    }
    // Clients IAP accepts tokens of without Caelo having set them stay too,
    // and are named: until now the job removed them every hour.
    const programmatic = new Set([
      ...oauth.settings.after.programmaticClients,
      ...(resourceOAuthOverride?.after.programmaticClients ?? []),
    ]);
    for (const id of programmatic) {
      if (id === unmanaged) continue;
      deps.log({
        severity: "WARNING",
        message: `Google IAP accepts tokens of the OAuth client ${id} (programmatic access), which was set in Google directly and is not set up in Caelo. Left as it is; remove it in Google's IAP settings if nothing of yours uses it.`,
        clientId: id,
      });
    }
  }
  return report({
    ...(iap ? { iap } : {}),
    ...(mcp ? { mcp } : {}),
    ...(oauthSettings ? { oauthSettings } : {}),
    ...(resourceOAuthOverride ? { resourceOAuthOverride } : {}),
  });
}

/**
 * The Google sign-in client as the Secret Manager secret holds it (contract
 * #806/#914): `{"client_id","client_secret"}`, `{}` while none is set.
 */
export interface OAuthClientFile {
  readonly client_id?: string;
  readonly client_secret?: string;
}

const RESOURCE_OAUTH_SETTINGS = "the OAuth settings of the admin's IAP resource";

/**
 * #914 — the project's IAP `oauthSettings` := exactly the configured Google
 * sign-in client (browser client + secret + programmatic clients). With no
 * client configured, only the client the Owner removed in Caelo is taken
 * out ({@link removeCaeloClient}). Undefined (and logged) on any failure; a
 * client that cannot be read — the database row, or the secret behind it —
 * leaves the settings as they are: clearing them then would lock every
 * account outside the organisation out because of a hiccup.
 *
 * @returns what was done, with what Caelo's database said the client is
 */
async function syncOAuthSettings(
  deps: SyncDeps,
  projectSettingsUrl: string,
  project: string,
  reportProblem: (problem: string) => void,
): Promise<
  { readonly settings: OAuthSettingsReconciled; readonly intent: OAuthClientIntent } | undefined
> {
  const what = "the project's IAP OAuth settings";
  const unchanged = (message: string): undefined => {
    deps.log({ severity: "ERROR", message: `${message}; ${what} left unchanged` });
    return undefined;
  };
  const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));
  let intent: OAuthClientIntent;
  try {
    intent = await deps.readOAuthClient();
  } catch (e) {
    return unchanged(`could not read the Google sign-in client: ${reason(e)}`);
  }
  const { clientId } = intent;
  if (!clientId) {
    const settings = await removeCaeloClient(
      deps,
      projectSettingsUrl,
      what,
      intent.removed?.clientId ?? null,
    );
    return settings ? { settings, intent } : undefined;
  }
  let file: OAuthClientFile;
  try {
    file = await deps.readOAuthClientFile();
  } catch (e) {
    return unchanged(`could not read the Google sign-in client's secret: ${reason(e)}`);
  }
  if (file.client_id !== clientId || !file.client_secret) {
    return unchanged(
      `the Google sign-in client recorded in Caelo (${clientId}) is not the one stored in Secret Manager (${file.client_id ?? "none"}) — save the client again under Settings → Google sign-in`,
    );
  }
  const desired: DesiredOAuthClient = { clientId, clientSecret: file.client_secret };
  // #967 — never hand IAP a client Google would refuse IAP's redirect for:
  // every sign-in would fail with IAP error code 9. Left unchanged, and
  // reported so Settings → Google sign-in shows the fix.
  const uri = iapRedirectUri(clientId);
  const verdict = await probeRedirectUri(deps.oauthProbe, clientId, uri);
  if (verdict.kind !== "registered") {
    const line = redirectUriLine(
      "redirect-uri-iap",
      uri,
      verdict,
      oauthClientConsoleUrl(project, clientId),
    );
    const problem = `${line.detail} ${line.nextStep ?? ""}`.trim();
    reportProblem(problem);
    return unchanged(
      `the Google sign-in client ${clientId} did not pass the redirect-URI check: ${problem}`,
    );
  }
  let r: OAuthSettingsReconciled;
  try {
    r = await reconcileOAuthSettings(deps.google, projectSettingsUrl, desired);
  } catch (e) {
    deps.log({ severity: "ERROR", message: `could not update ${what}: ${reason(e)}` });
    return undefined;
  }
  if (!r.changed) {
    deps.log({ severity: "INFO", message: `${what} already up to date` });
    return { settings: r, intent };
  }
  if (r.after.clientId !== r.before.clientId) {
    deps.log({
      severity: "INFO",
      message: `IAP now signs people in with the Google sign-in client ${clientId}; accounts outside the organisation can pass`,
      clientId,
    });
  }
  if (r.secretReason) {
    deps.log({
      severity: "INFO",
      message:
        r.secretReason === "differs"
          ? "IAP held another secret for the Google sign-in client; set the current one"
          : "IAP reported no hash of the client secret to compare against; set it again",
    });
  }
  if (r.before.clientId && r.before.clientId !== r.after.clientId) {
    deps.log({
      severity: "WARNING",
      message: `REMOVED OAuth client ${r.before.clientId} from IAP browser sign-in — not the Google sign-in client configured in Caelo`,
      clientId: r.before.clientId,
    });
  }
  for (const id of r.before.programmaticClients) {
    if (r.after.programmaticClients.includes(id)) continue;
    deps.log({
      severity: "WARNING",
      message: `REMOVED OAuth client ${id} from the project's IAP programmatic clients — not the Google sign-in client configured in Caelo`,
      clientId: id,
    });
  }
  return { settings: r, intent };
}

/**
 * No Google sign-in client is configured in Caelo: take the client the Owner
 * removed under Settings → Google sign-in (`removed`, null when none was)
 * out of `oauthSettings` at `settingsUrl`, and leave every other client as
 * it is. Undefined (and logged) when IAP could not be read or updated.
 */
async function removeCaeloClient(
  deps: SyncDeps,
  settingsUrl: string,
  what: string,
  removed: string | null,
): Promise<OAuthSettingsReconciled | undefined> {
  let r: OAuthSettingsReconciled;
  try {
    r = await removeOAuthClient(deps.google, settingsUrl, removed);
  } catch (e) {
    deps.log({
      severity: "ERROR",
      message: `could not update ${what}: ${e instanceof Error ? e.message : String(e)}`,
    });
    return undefined;
  }
  if (!r.changed) {
    deps.log({
      severity: "INFO",
      message: `${what}: no Google sign-in client is configured in Caelo and none of Caelo's is left to remove`,
    });
    return r;
  }
  if (r.before.clientId && !r.after.clientId) {
    deps.log({
      severity: "WARNING",
      message: `REMOVED OAuth client ${r.before.clientId} from IAP browser sign-in in ${what} — it was removed under Settings → Google sign-in; IAP uses its Google-managed client again, which admits only the organisation's accounts`,
      clientId: r.before.clientId,
    });
  }
  if (r.after.programmaticClients.length !== r.before.programmaticClients.length && removed) {
    deps.log({
      severity: "WARNING",
      message: `REMOVED OAuth client ${removed} from the programmatic clients in ${what} — it was removed under Settings → Google sign-in`,
      clientId: removed,
    });
  }
  return r;
}

/**
 * #914 — the admin IAP resource must not carry `oauthSettings` of its own:
 * a client there would override the project's (the IAP settings hierarchy
 * lets the lower level win), so a client set by hand — or by a release that
 * still wrote the resource — would keep IAP on it, and removing Google
 * sign-in would not take effect. Clears client, secret and programmatic
 * clients there (keeping `loginHint`); a no-op GET when none are set. Only
 * while a client is configured in Caelo: without one, a client on the
 * resource stays, like one on the project ({@link removeCaeloClient}).
 */
async function clearResourceOAuthOverride(
  deps: SyncDeps,
  iapResourceUrl: string,
): Promise<OAuthSettingsReconciled | undefined> {
  const what = RESOURCE_OAUTH_SETTINGS;
  let r: OAuthSettingsReconciled;
  try {
    r = await reconcileOAuthSettings(deps.google, iapResourceUrl, null);
  } catch (e) {
    deps.log({
      severity: "ERROR",
      message: `could not clear ${what}: ${e instanceof Error ? e.message : String(e)}`,
    });
    return undefined;
  }
  if (!r.changed) return r;
  const ids = [
    ...new Set([
      ...(r.before.clientId ? [r.before.clientId] : []),
      ...r.before.programmaticClients,
    ]),
  ];
  for (const id of ids) {
    deps.log({
      severity: "WARNING",
      message: `REMOVED OAuth client ${id} from ${what} — the Google sign-in client is set for the whole project, and a client on the resource itself would override it`,
      clientId: id,
    });
  }
  return r;
}

/**
 * Read the Google sign-in client file from Secret Manager (`latest` of
 * `secretResource`, `projects/<p>/secrets/<id>`). The job's SA holds
 * `secretAccessor` on exactly that secret (provisioning operator-access.ts).
 */
export async function readOAuthClientSecret(
  google: GoogleDeps,
  secretResource: string,
): Promise<OAuthClientFile> {
  const res = (await googleCall(
    google,
    `https://secretmanager.googleapis.com/v1/${secretResource}/versions/latest:access`,
    "GET",
  )) as { payload?: { data?: string } };
  const data = res.payload?.data;
  if (!data) throw new Error(`${secretResource}: the latest version has no payload`);
  const parsed = JSON.parse(Buffer.from(data, "base64").toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${secretResource}: the latest version is not a JSON object`);
  }
  return parsed as OAuthClientFile;
}

/**
 * #970 — record the run's report under its Cloud Run execution id
 * (`CLOUD_RUN_EXECUTION`, set by Cloud Run on every job task).
 */
export async function recordRunReport(
  call: (op: string, input: unknown) => Promise<unknown>,
  execution: string | undefined,
  report: SyncReport,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!execution?.trim()) {
    return {
      ok: false,
      error:
        "CLOUD_RUN_EXECUTION is not set, so this run's report cannot be recorded; the job runs as a Cloud Run job only.",
    };
  }
  const input: SyncRunReport = {
    execution: execution.trim(),
    outcome: report.outcome,
    refusedMembers: [...report.refusedMembers],
    errorCount: report.errorCount,
    signInClientProblem: report.signInClientProblem,
    unmanagedSignInClientId: report.unmanagedSignInClientId,
  };
  try {
    await call("users.record_operator_access_run", input);
    return { ok: true };
  } catch (e) {
    return {
      ok: false,
      error: `could not record this run's report: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

async function main(): Promise<void> {
  const log = (entry: LogEntry) => console.log(JSON.stringify(entry));
  let config: SyncJobConfig;
  try {
    config = configFromEnv(process.env);
  } catch (e) {
    log({ severity: "ERROR", message: e instanceof Error ? e.message : String(e) });
    process.exitCode = 1;
    return;
  }
  const google = defaultGoogleDeps();
  let adapter: DatabaseAdapter | undefined;
  const registry = new OperationRegistry();
  registry.register(operatorAccessMembersOp);
  registry.register(operatorOAuthClientForSyncOp);
  registry.register(operatorOAuthRemovalAppliedOp);
  registry.register(recordOperatorAccessRunOp);
  /** One connection for the reads and the run report, opened on first use. */
  const call = async (op: string, input: unknown): Promise<unknown> => {
    if (!adapter) {
      const email = await google.metadata("instance/service-accounts/default/email");
      const urls = cloudSqlIamDatabaseUrls(config.databaseHost, email, await google.accessToken());
      adapter = new DatabaseAdapter({
        adminDatabaseUrl: urls.admin,
        publicDatabaseUrl: urls.public,
        expectedRoles: { admin: urls.user, public: [urls.user] },
      });
    }
    const r = await execute(
      registry,
      adapter,
      {
        actorId: SYSTEM_ACTOR_ID,
        actorKind: "system",
        requestId: `operator-access-sync-${Date.now()}`,
      },
      op,
      input,
    );
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    return r.value;
  };
  const read = (op: string) => call(op, {});
  const readEmails = async () =>
    ((await read("users.operator_access_members")) as { emails: string[] }).emails;
  const readOAuthClient = async () =>
    (await read("operator_oauth.client_for_sync")) as OAuthClientIntent;
  const removalApplied = async (removed: RemovedOAuthClient) => {
    await call("operator_oauth.removal_applied", removed);
  };
  const readOAuthClientFile = () => readOAuthClientSecret(google, config.oauthClientSecret);
  try {
    const report = await runSync(config, {
      google,
      readEmails,
      readOAuthClient,
      removalApplied,
      readOAuthClientFile,
      oauthProbe: { fetch },
      log,
    });
    log({
      severity:
        report.outcome === "failed" ? "ERROR" : report.outcome === "succeeded" ? "INFO" : "WARNING",
      message:
        report.outcome === "succeeded"
          ? "operator access in sync"
          : report.outcome === "succeeded_with_warnings"
            ? `operator access in sync except ${report.refusedMembers.length} user(s) Google has no account for`
            : "operator access sync finished with errors",
    });
    // #970 — the admin learns who was refused from this report, so a run
    // that cannot record it fails loudly instead of looking clean.
    const recorded = await recordRunReport(call, process.env.CLOUD_RUN_EXECUTION, report);
    if (!recorded.ok) log({ severity: "ERROR", message: recorded.error });
    if (!report.ok || !recorded.ok) process.exitCode = 1;
  } finally {
    await adapter?.close();
  }
}

if (import.meta.main) await main();
