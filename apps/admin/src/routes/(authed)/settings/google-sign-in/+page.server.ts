// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #914 — Settings → Google sign-in: the Owner's guided setup of the
 * install's one Google OAuth client. With it, Google IAP signs people in
 * with this client instead of its Google-managed one, so users outside the
 * project's Google organisation (gmail.com, another company's Workspace)
 * can reach the admin; remote MCP signs in with the same client. The steps
 * and the self-check live in admin-core (security/google-sign-in/); this
 * route wires them to forms.
 *
 * #967 — nothing is stored or applied until the client passed the
 * preflight against Google (both redirect URIs, the ID/secret pair) and the
 * Owner confirmed that everyone signs in once more: `preflight` checks
 * only, `save` checks again and then switches. With a client configured,
 * the page load asks Google whether both redirect URIs are still on it, so
 * a URI removed in the console later shows here with the fix.
 *
 * Without a client set up here, the page also names a client Google IAP
 * signs people in with anyway: one set in Google directly, which the sync
 * job found and left in place (its run report). An Owner outside the
 * project's organisation gets in that way; the page offers to take the
 * client over, so Caelo keeps it and remote MCP can use it.
 *
 * `settings.write` for every action: the client decides who can get past
 * the admin's first gate.
 */

import {
  checkClientRedirectUris,
  emailsNeedingSignInClient,
  type GoogleSignInConfigureResult,
  googleIapGate,
  googleSignInClientInputSchema,
  offerOrganisationConfirmation,
  organisationProofEnabled,
  preflightGoogleSignInClient,
  provenOrganisationDomain,
  proveOrganisationFromRequest,
  recheckGoogleSignIn,
  removeGoogleSignInClient,
  type SelfCheckLine,
  saveGoogleSignInClient,
} from "@caelo-cms/admin-core";
import { execute, SYSTEM_ACTOR_ID } from "@caelo-cms/query-api";
import { fail } from "@sveltejs/kit";
import { assertCsrfToken } from "#lib/server/csrf.js";
import {
  currentGoogleSignInAvailability,
  googleSignInConfigureDeps,
} from "#lib/server/google-iap.js";
import { requirePermission } from "#lib/server/guards.js";
import { getQueryContext } from "#lib/server/query.js";
import type { Actions, PageServerLoad } from "./$types";

type ConfiguredClient = { clientId: string; configuredAt: string } | null;

async function configuredClient(locals: App.Locals): Promise<ConfiguredClient> {
  const { adapter, registry } = getQueryContext();
  const r = await execute(registry, adapter, locals.ctx, "operator_oauth.get", {});
  if (!r.ok) throw new Error(`operator_oauth.get failed: ${JSON.stringify(r.error)}`);
  return (r.value as { client: ConfiguredClient }).client;
}

/** The emails of the users with a role: only they pass IAP at all (users.operator_access_members). */
async function emailsWithRoles(locals: App.Locals): Promise<string[]> {
  const { adapter, registry } = getQueryContext();
  const r = await execute(registry, adapter, locals.ctx, "users.list", {});
  if (!r.ok) throw new Error(`users.list failed: ${JSON.stringify(r.error)}`);
  const users = (r.value as { users: { email: string; roles: string[] }[] }).users;
  return users.filter((u) => u.roles.length > 0).map((u) => u.email);
}

/** The organisation domain a verified IAP sign-in proved (migration 1191), or null. */
async function provenRecord(locals: App.Locals): Promise<string | null> {
  const { adapter, registry } = getQueryContext();
  const r = await execute(registry, adapter, locals.ctx, "google_organisation.get", {});
  if (!r.ok) throw new Error(`google_organisation.get failed: ${JSON.stringify(r.error)}`);
  return (r.value as { record: { domain: string } | null }).record?.domain ?? null;
}

/** A sign-in client Google IAP uses although none is set up in Caelo. */
type UnmanagedClient = { clientId: string; seenAt: string } | null;

/**
 * The client the operator-access sync job's newest run found in Google IAP
 * and left in place because Caelo did not set it; null when it found none
 * (or no run has reported yet).
 */
async function unmanagedClient(locals: App.Locals): Promise<UnmanagedClient> {
  const { adapter, registry } = getQueryContext();
  const r = await execute(registry, adapter, locals.ctx, "users.operator_access_run", {});
  if (!r.ok) throw new Error(`users.operator_access_run failed: ${JSON.stringify(r.error)}`);
  const run = (
    r.value as { run: { unmanagedSignInClientId: string | null; finishedAt: string } | null }
  ).run;
  return run?.unmanagedSignInClientId
    ? { clientId: run.unmanagedSignInClientId, seenAt: run.finishedAt }
    : null;
}

export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, "settings.read");
  const availability = currentGoogleSignInAvailability();
  if (availability.status !== "available") {
    return {
      availability,
      client: null,
      unmanagedClient: null as UnmanagedClient,
      organisation: "unknown" as readonly string[] | "none" | "unknown",
      organisationProven: false,
      organisationProofEnabled: organisationProofEnabled(),
      offerOrganisationConfirmation: false,
      outsideOrganisation: [] as string[],
      redirectChecks: [] as SelfCheckLine[],
    };
  }
  const [client, emails, record, unmanaged] = await Promise.all([
    configuredClient(locals),
    emailsWithRoles(locals),
    provenRecord(locals),
    unmanagedClient(locals),
  ]);
  // The provisioner's record, else the domain a verified sign-in proved
  // (identity-gate.ts). The proof is about the organisation, so it holds
  // with or without a client: the list is also the warning before removing
  // one.
  const proven = provenOrganisationDomain(availability.organisationDomains, record);
  // The users who can sign in only through the client: outside the
  // organisation IAP's built-in sign-in admits.
  const outsideOrganisation = emailsNeedingSignInClient(
    googleIapGate(availability.organisationDomains),
    emails,
    record,
  );
  const organisation = proven ? [proven] : availability.organisationDomains;
  // Two read-only GETs of Google's authorize endpoint (preflight.ts).
  const redirectChecks = client
    ? await checkClientRedirectUris(deps().check ?? { fetch }, {
        projectId: availability.projectId,
        clientId: client.clientId,
        brokerRedirectUri: availability.brokerRedirectUri,
      })
    : [];
  return {
    availability,
    client,
    // With a client set up here the sync job replaces any other, so an older
    // report's finding no longer applies.
    unmanagedClient: client ? null : unmanaged,
    organisation,
    organisationProven: proven !== null,
    organisationProofEnabled: organisationProofEnabled(),
    offerOrganisationConfirmation: offerOrganisationConfirmation({
      signInClientConfigured: client !== null,
      organisation,
      proven: proven !== null,
    }),
    outsideOrganisation,
    redirectChecks,
  };
};

/** A configure result as the page's `form`; failures as 4xx/5xx with the step. */
function respond(
  action: "save" | "remove" | "check",
  r: GoogleSignInConfigureResult,
  clientId?: string,
) {
  if (!r.ok) {
    const status =
      r.step === "confirm" || r.step === "preflight" ? 400 : r.step === "secret" ? 502 : 500;
    return fail(status, {
      action,
      error: r.error,
      nextStep: r.nextStep,
      step: r.step,
      ...(r.checks ? { checks: [...r.checks] } : {}),
      // The ID stays for fixing in place; the secret is never echoed back.
      ...(clientId !== undefined ? { clientId } : {}),
    });
  }
  return { action, ok: true as const, checks: r.checks, allOk: r.checks.every((c) => c.ok) };
}

function available() {
  const a = currentGoogleSignInAvailability();
  return a.status === "available" ? a : null;
}

const NOT_AVAILABLE = "Google sign-in is not available on this install.";

const deps = () => googleSignInConfigureDeps();

/** The client form, parsed; a field-error result to return as-is when it is invalid. */
function parseClientForm(action: "preflight" | "save", form: FormData) {
  const clientId = String(form.get("clientId") ?? "");
  const parsed = googleSignInClientInputSchema.safeParse({
    clientId,
    clientSecret: String(form.get("clientSecret") ?? ""),
    consentConfirmed: form.get("consentConfirmed") === "yes",
    reLoginConfirmed: form.get("reLoginConfirmed") === "yes",
  });
  if (parsed.success) return { ok: true as const, input: parsed.data };
  const fieldErrors: Record<string, string> = {};
  for (const issue of parsed.error.issues) {
    const field = String(issue.path[0] ?? "form");
    fieldErrors[field] ??= issue.message;
  }
  // The secret is never echoed back; the client ID is, so it can be fixed in place.
  return {
    ok: false as const,
    response: fail(400, { action, error: "Check the highlighted fields.", fieldErrors, clientId }),
  };
}

export const actions: Actions = {
  /** #967 — "Check the client": ask Google, store nothing. */
  preflight: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    const target = available();
    if (!target) return fail(409, { action: "preflight", error: NOT_AVAILABLE });
    const parsed = parseClientForm("preflight", form);
    if (!parsed.ok) return parsed.response;
    const r = await preflightGoogleSignInClient(target, parsed.input, deps());
    if (!r.ok) {
      return fail(400, {
        action: "preflight",
        error: r.error,
        nextStep: r.nextStep,
        step: r.step,
        checks: [...r.checks],
        clientId: parsed.input.clientId,
      });
    }
    return {
      action: "preflight",
      ok: true as const,
      passed: true as const,
      checks: [...r.checks],
      clientId: parsed.input.clientId,
      replacing: (await configuredClient(locals)) !== null,
    };
  },

  save: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    const target = available();
    if (!target) return fail(409, { action: "save", error: NOT_AVAILABLE });
    const parsed = parseClientForm("save", form);
    if (!parsed.ok) return parsed.response;
    const { adapter, registry } = getQueryContext();
    const r = await saveGoogleSignInClient(
      registry,
      adapter,
      locals.ctx,
      target,
      parsed.input,
      deps(),
    );
    return respond("save", r, parsed.input.clientId);
  },

  remove: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    const target = available();
    if (!target) return fail(409, { action: "remove", error: NOT_AVAILABLE });
    // The page names who loses access before this button appears; a request
    // without that confirmation (a stale tab, a crafted POST) changes nothing.
    if (form.get("confirm") !== "remove") {
      return fail(400, {
        action: "remove",
        error: "Confirm the removal: the users listed on the page lose access to the admin.",
      });
    }
    const client = await configuredClient(locals);
    const { adapter, registry } = getQueryContext();
    return respond(
      "remove",
      await removeGoogleSignInClient(
        registry,
        adapter,
        locals.ctx,
        target,
        client?.clientId ?? null,
        deps(),
      ),
    );
  },

  /**
   * Prove the organisation from this Owner's own IAP sign-in (admin-core
   * security/organisation-proof.ts) and record it for the identity gate,
   * replacing an earlier record (a wrong one is corrected this way). Nothing
   * is taken from the form.
   */
  confirm_organisation: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    const user = locals.user;
    if (!user) return fail(401, { action: "confirm_organisation", error: "Sign in again." });
    // Until #1983 pins IAP's managed client, no sign-in can prove it; the
    // page offers no button then, and a crafted POST changes nothing.
    if (!organisationProofEnabled()) {
      return fail(409, {
        action: "confirm_organisation",
        error:
          "Caelo cannot take the organisation from a Google sign-in on this release. Set up Google sign-in below to add new users.",
      });
    }
    const proof = await proveOrganisationFromRequest(request, user.email);
    if (proof.kind !== "proven") {
      return fail(400, {
        action: "confirm_organisation",
        error:
          proof.kind === "mismatch"
            ? proof.message
            : `Your Google sign-in does not prove this project's organisation: ${proof.reason}. Set up Google sign-in below instead; it admits any Google account that is a user here.`,
      });
    }
    const { adapter, registry } = getQueryContext();
    // The proof is the route's (IAP's signed assertion for this Owner);
    // the op is the system's, which alone writes the record.
    const r = await execute(
      registry,
      adapter,
      { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: locals.ctx.requestId },
      "google_organisation.record",
      { organisation: { domain: proof.domain, assertedEmail: proof.assertedEmail } },
    );
    if (!r.ok) {
      return fail(500, {
        action: "confirm_organisation",
        error: `The organisation could not be recorded: ${JSON.stringify(r.error)}`,
      });
    }
    const written = r.value as { recorded: boolean; replaced: string | null };
    if (!written.recorded) {
      return fail(500, {
        action: "confirm_organisation",
        error:
          "The organisation was proven but not recorded. Try again; if it keeps failing, the admin's log names the database error.",
      });
    }
    return {
      action: "confirm_organisation",
      ok: true as const,
      domain: proof.domain,
      replaced: written.replaced,
    };
  },

  check: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    const target = available();
    if (!target) return fail(409, { action: "check", error: NOT_AVAILABLE });
    const client = await configuredClient(locals);
    const { adapter, registry } = getQueryContext();
    return respond(
      "check",
      await recheckGoogleSignIn(
        registry,
        adapter,
        locals.ctx,
        target,
        client?.clientId ?? null,
        deps(),
      ),
    );
  },
};
