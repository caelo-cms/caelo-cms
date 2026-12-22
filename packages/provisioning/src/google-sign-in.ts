// SPDX-License-Identifier: MPL-2.0

/**
 * #1827 — `cms-provision google-sign-in`: set up the install's Google sign-in
 * client from a terminal. The installer runs the same steps when the Owner
 * could not sign in otherwise.
 *
 * Why a terminal. Google IAP's built-in sign-in admits only accounts of the
 * project's own Google organisation. An Owner outside it (a Gmail address,
 * or a project that belongs to no organisation) cannot open the admin in a
 * browser, and Settings → Google sign-in, which sets up the install's own
 * sign-in client, is inside the admin. Before this command the only way in
 * was to set a client in Google's IAP settings by hand, which Caelo did not
 * know and the operator-access sync job removed again.
 *
 * What it does. Nothing here stores a client itself: every step asks the
 * admin over admin-internal.ts (`/api/internal/google-sign-in`), which runs
 * what the settings page runs. That channel passes IAP as the install's
 * `caelo-mcp` service account, so it works whichever sign-in client IAP has.
 * The client secret goes from the hidden prompt to the admin and from there
 * to Secret Manager; it is never printed, written to a file or logged.
 *
 * @example
 *   cms-provision google-sign-in --project my-caelo-project
 */

import { isNonOrganisationEmailDomain } from "@caelo-cms/shared";
import {
  type AdminInternalDeps,
  type AdminInternalResult,
  type AdminInternalTarget,
  callAdminInternal,
  type GoogleAdminTarget,
} from "./admin-internal.js";
import { lbCertProbe } from "./cert-wait.js";
import { activeAccount, gcloud as defaultGcloud } from "./gcloud.js";
import type { InstallMetadata } from "./install-state.js";
import { resolveGoogleOrgDomain } from "./remote-mcp.js";
import { selfCommand } from "./self-command.js";

/** Token scope the admin endpoint checks (apps/admin …/api/internal/google-sign-in). */
export const GOOGLE_SIGN_IN_SCOPE = "security.google_sign_in";
const ENDPOINT = "/api/internal/google-sign-in";
const INTRODUCED_BY = "#1827";

/** A Google OAuth 2.0 client ID, as @caelo-cms/shared `GOOGLE_OAUTH_CLIENT_ID` (the admin checks again). */
const CLIENT_ID = /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/;
/** A client secret as the Google console shows it, as admin-core `GOOGLE_OAUTH_CLIENT_SECRET`. */
const CLIENT_SECRET = /^[A-Za-z0-9_-]{16,128}$/;

/** `CAELO_GOOGLE_ORG_DOMAIN` of a project in no organisation (remote-mcp.ts). */
const NO_ORGANISATION = "none";

/** What IAP's built-in sign-in does with an address. */
export type BuiltInSignIn = "passes" | "refused" | "unknown";

/**
 * Whether `email` gets through Google IAP's built-in sign-in, which admits
 * only accounts of the project's own organisation.
 *
 * @param orgDomain - the organisation's domain(s) as remote-mcp.ts
 *   `resolveGoogleOrgDomain` reads them, `none` for a project in no
 *   organisation, undefined when they could not be read
 */
export function builtInSignIn(email: string, orgDomain: string | undefined): BuiltInSignIn {
  const domain = email
    .slice(email.lastIndexOf("@") + 1)
    .trim()
    .toLowerCase();
  // A public mail service's domain is no organisation's, so its addresses are
  // refused also where the organisation could not be read.
  if (isNonOrganisationEmailDomain(domain)) return "refused";
  const value = (orgDomain ?? "").trim().toLowerCase();
  if (value === "") return "unknown";
  if (value === NO_ORGANISATION) return "refused";
  const domains = value
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
  return domains.includes(domain) ? "passes" : "refused";
}

/** IAP's redirect URI for a custom OAuth client (as @caelo-cms/shared `iapRedirectUri`). */
export function iapRedirectUri(clientId: string): string {
  return `https://iap.googleapis.com/v1/oauth/clientIds/${clientId}:handleRedirect`;
}

/** What the install needs for the setup, as the admin describes it. */
export interface SignInSetupInfo {
  readonly status: "available";
  readonly projectId: string;
  readonly adminUrl: string;
  /** Redirect URI 1: the remote-MCP broker's callback. */
  readonly brokerRedirectUri: string;
  readonly createClientUrl: string;
  readonly clientsUrl: string;
  readonly audienceUrl: string;
}

/** Whether this install can have a Google sign-in client at all. */
export type SignInAvailability =
  | SignInSetupInfo
  | {
      readonly status: "needs-upgrade";
      readonly missing: readonly string[];
      readonly nextStep: string;
    }
  | { readonly status: "not-available"; readonly reason: string };

/** Where Google sign-in stands on the install. */
export interface GoogleSignInState {
  readonly availability: SignInAvailability;
  /** The client set up in Caelo. */
  readonly client?: { readonly clientId: string; readonly configuredAt: string } | null;
  /** A client Google IAP uses that Caelo did not set. */
  readonly unmanagedClient?: { readonly clientId: string; readonly seenAt: string } | null;
}

/** One line of a check the admin ran (admin-core `PreflightLine` / `SelfCheckLine`). */
export interface SignInCheckLine {
  readonly id: string;
  readonly label: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly nextStep?: string;
}

/** The client as the operator typed it. */
export interface SignInClientInput {
  readonly clientId: string;
  readonly clientSecret: string;
  /** The operator confirmed the consent screen is External and In production. */
  readonly consentConfirmed: boolean;
}

/** The admin's answer to `check`: nothing was stored either way. */
export interface SignInCheckResult {
  readonly passed: boolean;
  readonly checks: readonly SignInCheckLine[];
  readonly error?: string;
  readonly nextStep?: string;
}

/** The admin's answer to `set`. */
export interface SignInSetResult {
  /** False: nothing changed, or the step named in `step` failed. */
  readonly stored: boolean;
  readonly checks: readonly SignInCheckLine[];
  /** With `stored`: whether the self-check after the switch passed too. */
  readonly allOk?: boolean;
  readonly step?: string;
  readonly error?: string;
  readonly nextStep?: string;
}

/**
 * The admin of a cloud install recorded in install.json, or why this command
 * does not apply to it: only the Google Cloud installs sit behind Google IAP.
 */
export function googleSignInTarget(
  meta: Pick<InstallMetadata, "installId" | "provider" | "projectId" | "region" | "domain">,
): AdminInternalResult<GoogleAdminTarget> {
  const unrecorded = (what: string) => ({
    ok: false as const,
    error: `install ${meta.installId} has no ${what} recorded in install.json; re-run the installer to record it.`,
  });
  switch (meta.provider) {
    case "gcp-firebase":
      if (!meta.projectId || !meta.region) return unrecorded("project or region");
      return {
        ok: true,
        value: { provider: "gcp-firebase", projectId: meta.projectId, region: meta.region },
      };
    case "gcp":
      if (!meta.projectId || !meta.domain) return unrecorded("project or domain");
      return {
        ok: true,
        value: { provider: "gcp", projectId: meta.projectId, domain: meta.domain },
      };
    default:
      return {
        ok: false,
        error: `Google sign-in belongs to Google IAP, which only the Google Cloud installs (gcp, gcp-firebase) put in front of the admin. This install is ${meta.provider}: its identity proxy is set up where it runs.`,
      };
  }
}

/**
 * Why a request must not go to the admin `target` names, or null when it
 * may. Every request here carries the install's internal token, and two of
 * them the client secret, so the host has to be one this project serves.
 *
 * On `gcp` the admin answers on `admin.<domain>`, and the domain comes from
 * install.json, which a run with `--project` reads from the project's bucket
 * (the update job can write there). The request goes out only when a
 * managed certificate of this project's own load balancer is active for that
 * host: a file cannot point it at a host the project does not serve. On
 * `gcp-firebase` the address is read from the admin's Cloud Run service
 * itself (admin-internal-google.ts), so there is nothing to compare.
 */
export async function adminHostProblem(
  target: AdminInternalTarget,
  deps: AdminInternalDeps,
): Promise<string | null> {
  if (target.provider !== "gcp") return null;
  const hostname = `admin.${target.domain}`;
  const probe = await lbCertProbe(deps.run ?? defaultGcloud, {
    projectId: target.projectId,
    hostname,
  });
  if (probe.state === "ready") return null;
  return `${hostname} is not a host the load balancer of ${target.projectId} holds an active certificate for (${probe.state === "error" ? probe.error : probe.detail}). The request would carry the install's internal token and the client secret, so it was not sent. Check the domain recorded for this install (install.json) and that the admin's certificate is active (\`gcloud compute ssl-certificates list --global --project=${target.projectId}\`).`;
}

async function call<T>(
  target: AdminInternalTarget,
  body: Record<string, unknown>,
  deps: AdminInternalDeps,
): Promise<AdminInternalResult<T>> {
  const problem = await adminHostProblem(target, deps);
  if (problem) return { ok: false, error: problem };
  const r = await callAdminInternal<T>(
    target,
    { endpoint: ENDPOINT, scope: GOOGLE_SIGN_IN_SCOPE, body, introducedBy: INTRODUCED_BY },
    deps,
  );
  return r.ok ? { ok: true, value: r.value.answer } : r;
}

/** Where Google sign-in stands on the install. Changes nothing. */
export function describeGoogleSignIn(
  target: AdminInternalTarget,
  deps: AdminInternalDeps = {},
): Promise<AdminInternalResult<GoogleSignInState>> {
  return call<GoogleSignInState>(target, { action: "describe" }, deps);
}

/** Ask Google, through the admin, whether the client is complete. Stores nothing. */
export function checkGoogleSignInClient(
  target: AdminInternalTarget,
  client: SignInClientInput,
  deps: AdminInternalDeps = {},
): Promise<AdminInternalResult<SignInCheckResult>> {
  return call<SignInCheckResult>(target, { action: "check", ...client }, deps);
}

/**
 * Store the client, hand it to Google IAP and run the admin's self-check.
 * The caller has the operator's confirmation that everyone signs in once
 * more. Names the active gcloud account for the admin's audit row.
 */
export async function setGoogleSignInClient(
  target: AdminInternalTarget,
  client: SignInClientInput,
  deps: AdminInternalDeps = {},
): Promise<AdminInternalResult<SignInSetResult>> {
  const account = await activeAccount(deps.run ?? defaultGcloud);
  if (!account || /\s/.test(account)) {
    return {
      ok: false,
      error:
        "read the active gcloud account: none is signed in. Run `gcloud auth login` with the account you provisioned with.",
    };
  }
  return call<SignInSetResult>(
    target,
    { action: "set", ...client, reLoginConfirmed: true, requestedBy: account },
    deps,
  );
}

/** Why `value` is not a client ID, or undefined when it is. */
export function clientIdProblem(value: string): string | undefined {
  return CLIENT_ID.test(value.trim())
    ? undefined
    : "A client ID looks like 123456789012-abc123def456.apps.googleusercontent.com";
}

/** Why `value` is not a client secret, or undefined when it is. */
export function clientSecretProblem(value: string): string | undefined {
  return CLIENT_SECRET.test(value.trim())
    ? undefined
    : "Paste the client secret exactly as the Google console shows it (it starts with GOCSPX-)";
}

/** The operator side of {@link runGoogleSignInSetup}: clack in the CLI, fakes in tests. */
export interface SignInPrompts {
  /** Show lines to the operator. */
  readonly say: (lines: readonly string[]) => void;
  /** Ask for a line of text; null when cancelled. */
  readonly ask: (
    message: string,
    opts: { readonly initial?: string; readonly validate: (value: string) => string | undefined },
  ) => Promise<string | null>;
  /** Ask for a secret without showing it; null when cancelled. */
  readonly askSecret: (
    message: string,
    validate: (value: string) => string | undefined,
  ) => Promise<string | null>;
  /** A yes/no question; null when cancelled. */
  readonly confirm: (message: string) => Promise<boolean | null>;
}

/** How {@link runGoogleSignInSetup} ended. */
export type SignInSetupOutcome =
  /** The client is stored and IAP has it; `allOk` false when a self-check line still fails. */
  | { readonly kind: "done"; readonly clientId: string; readonly allOk: boolean }
  /** Not an install that has Google sign-in. */
  | { readonly kind: "not-available"; readonly reason: string }
  /** The operator stopped; nothing changed. */
  | { readonly kind: "cancelled" }
  /** A step failed; `error` carries the next step. */
  | { readonly kind: "failed"; readonly error: string };

/** A check line as the terminal shows it. */
export function checkLineText(line: SignInCheckLine): string[] {
  return [
    `  ${line.ok ? "ok    " : "FAILED"}  ${line.label}: ${line.detail}`,
    ...(!line.ok && line.nextStep ? [`          ${line.nextStep}`] : []),
  ];
}

/** What the operator does in Google's console before the client ID can be typed. */
export function consoleSteps(info: SignInSetupInfo): string[] {
  return [
    "Step 1. Let any Google account sign in (the consent screen):",
    `  ${info.audienceUrl}`,
    '  If Google asks you to set up the app first ("Get started"): any app name, your email.',
    "  User type: External. Publishing status: In production (click Publish app).",
    "  Caelo asks only for name and email, so Google does not review the app.",
    "",
    "Step 2. Create the sign-in client:",
    `  ${info.createClientUrl}`,
    "  Application type: Web application. Name: Caelo sign-in.",
    '  Leave "Use this client for an AI-powered agent" unchecked.',
    "  Click Create and keep the window with the client ID and secret open.",
  ];
}

/** Both redirect URIs the client needs, once its ID is known. */
export function redirectUriSteps(info: SignInSetupInfo, clientId: string): string[] {
  return [
    "Step 3. Add both redirect URIs to the client and click Save:",
    `  https://console.cloud.google.com/auth/clients/${encodeURIComponent(clientId)}?project=${encodeURIComponent(info.projectId)}`,
    "  Redirect URI 1 (remote MCP):",
    `    ${info.brokerRedirectUri}`,
    "  Redirect URI 2 (Google IAP; without it nobody can sign in to the admin):",
    `    ${iapRedirectUri(clientId)}`,
  ];
}

/**
 * The guided setup: where the install stands, the console steps, the client
 * ID and secret, the admin's check against Google (repeated until it passes
 * or the operator stops), the confirmation that everyone signs in once more,
 * then the switch and its self-check.
 *
 * @param opts.reason - why the caller starts the setup (the installer names
 *   the Owner's address), shown first
 */
export async function runGoogleSignInSetup(
  target: AdminInternalTarget,
  prompts: SignInPrompts,
  deps: AdminInternalDeps = {},
  opts: { readonly reason?: readonly string[] } = {},
): Promise<SignInSetupOutcome> {
  const state = await describeGoogleSignIn(target, deps);
  if (!state.ok) return { kind: "failed", error: state.error };
  const { availability, client, unmanagedClient } = state.value;
  if (availability.status === "not-available") {
    return { kind: "not-available", reason: availability.reason };
  }
  if (availability.status === "needs-upgrade") {
    return { kind: "failed", error: availability.nextStep };
  }
  const info = availability;
  if (opts.reason) prompts.say(opts.reason);

  if (client) {
    prompts.say([
      `Google sign-in is set up: client ${client.clientId}, since ${client.configuredAt.slice(0, 10)}.`,
      "Entering another client replaces it; entering the same one stores a new secret.",
    ]);
    const replace = await prompts.confirm("Replace the current sign-in client?");
    if (!replace) return { kind: "cancelled" };
  } else if (unmanagedClient) {
    prompts.say([
      `Google already signs people in with client ${unmanagedClient.clientId}, which was set in Google directly.`,
      "Caelo leaves it in place but does not manage it. Enter that client here to take it over",
      "(steps 1 and 2 are done already if signing in works today), or another one to replace it.",
    ]);
  }

  prompts.say(["", ...consoleSteps(info), ""]);
  const consent = await prompts.confirm(
    "Is the consent screen External and In production? (Google offers no way to check this.)",
  );
  if (consent === null) return { kind: "cancelled" };
  if (!consent) {
    return {
      kind: "failed",
      error: `Publish the consent screen first (${info.audienceUrl}): in "Testing" only listed test users can sign in, and Google ends every sign-in after 7 days. Then run \`cms-provision google-sign-in\` again.`,
    };
  }

  let input: SignInClientInput | null = null;
  for (;;) {
    if (!input) {
      const clientId = await prompts.ask("Client ID", {
        ...(unmanagedClient && CLIENT_ID.test(unmanagedClient.clientId)
          ? { initial: unmanagedClient.clientId }
          : {}),
        validate: clientIdProblem,
      });
      if (clientId === null) return { kind: "cancelled" };
      prompts.say(["", ...redirectUriSteps(info, clientId.trim()), ""]);
      const clientSecret = await prompts.askSecret(
        "Step 4. Client secret (hidden; it goes to Secret Manager and nowhere else)",
        clientSecretProblem,
      );
      if (clientSecret === null) return { kind: "cancelled" };
      input = {
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim(),
        consentConfirmed: true,
      };
    }
    const checked = await checkGoogleSignInClient(target, input, deps);
    if (!checked.ok) return { kind: "failed", error: checked.error };
    prompts.say(["Google's answer:", ...checked.value.checks.flatMap(checkLineText)]);
    if (checked.value.passed) break;
    prompts.say([
      "",
      checked.value.error ?? "The client is not complete yet.",
      ...(checked.value.nextStep ? [checked.value.nextStep] : []),
      "Nothing was stored and Google IAP was not touched.",
    ]);
    const again = await prompts.confirm(
      "Check the same client again? (No: enter the client ID and secret again.)",
    );
    if (again === null) return { kind: "cancelled" };
    if (!again) input = null;
  }

  prompts.say([
    "",
    "Every user signs in to the admin once more: Google IAP ties each sign-in to its",
    "sign-in client, so switching signs everybody out. Remote MCP connections connect again too.",
  ]);
  const go = await prompts.confirm("Switch sign-in to this client?");
  if (!go) return { kind: "cancelled" };

  const set = await setGoogleSignInClient(target, input, deps);
  if (!set.ok) return { kind: "failed", error: set.error };
  if (!set.value.stored) {
    prompts.say(set.value.checks.flatMap(checkLineText));
    return {
      kind: "failed",
      error: `${set.value.error ?? "the client was not stored"} ${set.value.nextStep ?? ""}`.trim(),
    };
  }
  prompts.say(["After the switch:", ...set.value.checks.flatMap(checkLineText)]);
  return { kind: "done", clientId: input.clientId, allOk: set.value.allOk !== false };
}

/** What the command says once {@link runGoogleSignInSetup} ended. */
export function setupOutcomeLines(outcome: SignInSetupOutcome, adminUrl?: string): string[] {
  switch (outcome.kind) {
    case "done":
      return outcome.allOk
        ? [
            `Google sign-in is set up with client ${outcome.clientId}.`,
            `Sign in at ${adminUrl ?? "the admin"} with your Google account. Caelo keeps the client in place from now on.`,
          ]
        : [
            `The client ${outcome.clientId} is stored, but a check above still fails.`,
            "Google IAP picks up new settings within a few minutes. Run `cms-provision google-sign-in` again",
            "to see the checks, or open Settings → Google sign-in once you are in.",
          ];
    case "not-available":
      return [outcome.reason];
    case "cancelled":
      return ["Stopped. Nothing was changed."];
    case "failed":
      return [outcome.error];
  }
}

/** {@link ownerSignInStep}'s seams. */
export interface OwnerSignInDeps extends AdminInternalDeps {
  /** The project's organisation domain, `none`, or why it could not be read. */
  readonly readOrgDomain?: (
    projectId: string,
  ) => Promise<
    { readonly ok: true; readonly domain: string } | { readonly ok: false; readonly error: string }
  >;
}

/**
 * The installer's check before it shows the Owner setup link: can the Owner
 * get past Google IAP at all? Its built-in sign-in refuses an address
 * outside the project's organisation, and then the link leads to "You don't
 * have access". In that case the guided setup runs right here (with
 * `prompts`), or the summary names the command for it.
 *
 * @param args.prompts - the operator's terminal; null on a run that must
 *   not ask (non-interactive, or output that goes to a log)
 * Never throws: the step is advice at the end of a finished install, and a
 * network error here must not keep the installer from showing the setup
 * link and the DNS records. What went wrong is in the lines it returns.
 *
 * @returns lines for the summary under the setup link; empty when the Owner
 *   can sign in as things are
 */
export async function ownerSignInStep(
  args: {
    readonly target: GoogleAdminTarget;
    readonly ownerEmail: string;
    readonly prompts: SignInPrompts | null;
  },
  deps: OwnerSignInDeps = {},
): Promise<string[]> {
  try {
    return await ownerSignIn(args, deps);
  } catch (e) {
    return [
      `Could not check whether ${args.ownerEmail} can sign in to the admin: ${e instanceof Error ? e.message : String(e)}`,
      `If Google answers "You don't have access", run: ${selfCommand("google-sign-in", "--project", args.target.projectId)}`,
    ];
  }
}

async function ownerSignIn(
  args: {
    readonly target: GoogleAdminTarget;
    readonly ownerEmail: string;
    readonly prompts: SignInPrompts | null;
  },
  deps: OwnerSignInDeps,
): Promise<string[]> {
  const { target, ownerEmail, prompts } = args;
  const readOrg =
    deps.readOrgDomain ??
    ((projectId: string) => resolveGoogleOrgDomain(projectId, deps.run ? { run: deps.run } : {}));
  const org = await readOrg(target.projectId);
  const verdict = builtInSignIn(ownerEmail, org.ok ? org.domain : undefined);
  if (verdict === "passes") return [];
  const command = selfCommand("google-sign-in", "--project", target.projectId);
  if (verdict === "unknown") {
    // A client that is set up answers the question whatever the organisation.
    const known = await describeGoogleSignIn(target, deps);
    if (known.ok && known.value.client) return [];
    return [
      `Could not read this project's Google organisation${org.ok ? "" : ` (${org.error})`}, so it is not known whether ${ownerEmail} can sign in.`,
      `If Google answers "You don't have access", run: ${command}`,
    ];
  }
  const why = !org.ok
    ? `${ownerEmail} belongs to a public mail service, and Google's built-in sign-in lets in only accounts of this project's own Google organisation.`
    : org.domain === NO_ORGANISATION
      ? `This Google Cloud project belongs to no organisation, so Google's built-in sign-in lets nobody into the admin, ${ownerEmail} included.`
      : `${ownerEmail} is outside this project's Google organisation (${org.domain}), and Google's built-in sign-in lets in only that organisation's accounts.`;
  const later = [
    why,
    `Before you open the setup link, set up the install's own sign-in client: ${command}`,
  ];
  const state = await describeGoogleSignIn(target, deps);
  if (!state.ok)
    return [...later, `(The admin could not be asked where this stands: ${state.error})`];
  if (state.value.client) return [];
  if (!prompts) return later;
  prompts.say([
    "",
    why,
    "The install needs its own Google sign-in client. It takes about five minutes in Google's console.",
  ]);
  if (!(await prompts.confirm("Set it up now?"))) return later;
  const outcome = await runGoogleSignInSetup(target, prompts, deps);
  if (outcome.kind === "done" && outcome.allOk) {
    return [`Google sign-in is set up (client ${outcome.clientId}): ${ownerEmail} can sign in.`];
  }
  return [...setupOutcomeLines(outcome), `To run the setup again: ${command}`];
}
