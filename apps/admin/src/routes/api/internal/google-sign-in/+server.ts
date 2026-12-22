// SPDX-License-Identifier: MPL-2.0

/**
 * POST /api/internal/google-sign-in
 *
 * Settings → Google sign-in for an operator who cannot open that page: what
 * `cms-provision google-sign-in` and the installer call, as the operator's
 * own cloud identity, through the admin's IAP.
 *
 * Why it exists. Google IAP's built-in sign-in admits only accounts of the
 * project's own Google organisation. An Owner outside it (a Gmail address, a
 * project in no organisation) cannot pass IAP in a browser, so the page that
 * sets up the sign-in client is behind the gate it opens. This endpoint is
 * reached with a service-account credential instead, which IAP accepts
 * whichever sign-in client it has, and runs the same steps as the page
 * (security/google-sign-in/configure.ts): nothing here is a second way to
 * store a client.
 *
 * Body, by `action`:
 *   - `describe`: what the install needs (console links, the broker redirect
 *     URI), the client set up now, and a client Google uses that Caelo did
 *     not set. Changes nothing.
 *   - `check`: ask Google whether the client is complete (#967). Stores
 *     nothing.
 *   - `set`: check again, then store the client, hand it to IAP and run the
 *     self-check. Needs `reLoginConfirmed: true` (everyone signs in once
 *     more) and `requestedBy`.
 *
 * Bearer-authed with the internal HMAC token (scope
 * `security.google_sign_in`) in `x-caelo-internal-token`; `Authorization`
 * carries the IAP credential. The caller already controls the install: it
 * read the internal secret from Secret Manager and may sign as the service
 * account IAP lets in (packages/provisioning admin-internal-google.ts), so it
 * could set any IAP client in Google directly. Going through Caelo is what
 * makes the client one Caelo knows and keeps.
 *
 * The client secret goes to Secret Manager and nowhere else: not into the
 * database, the audit log, a log line or an answer. `requestedBy` is the
 * gcloud account the CLI ran as, self-asserted and recorded as such in the
 * audit row (the same rule as /api/internal/owner-reset).
 */

import {
  googleSignInClientInputSchema,
  preflightGoogleSignInClient,
  saveGoogleSignInClient,
} from "@caelo-cms/admin-core";
import { execute } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import {
  currentGoogleSignInAvailability,
  googleSignInConfigureDeps,
} from "#lib/server/google-iap.js";
import { internalAuthRefusal } from "#lib/server/internal-jwt.js";
import { getQueryContext } from "#lib/server/query.js";

/** Token scope; the CLI signs the same string (packages/provisioning google-sign-in.ts). */
const SCOPE = "security.google_sign_in";
const SOURCE = "cms-provision google-sign-in";

const SYSTEM_CTX: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "internal-google-sign-in",
};

/** A gcloud account, bounded as in /api/internal/owner-reset (it goes into the audit log). */
const requestedBy = z
  .string()
  .min(3)
  .max(320)
  .regex(/^[A-Za-z0-9._%+@:/=-]+$/, "must be the gcloud account the command ran as");

/** The client as the CLI sends it; the fields are validated like the page's form. */
const client = { clientId: z.string(), clientSecret: z.string(), consentConfirmed: z.boolean() };

const body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("describe") }).strict(),
  z.object({ action: z.literal("check"), ...client }).strict(),
  z
    .object({ action: z.literal("set"), ...client, reLoginConfirmed: z.literal(true), requestedBy })
    .strict(),
]);

const refuse = (status: number, error: string) => json({ ok: false, error }, { status });

async function read<T>(op: string): Promise<T> {
  const { adapter, registry } = getQueryContext();
  const r = await execute(registry, adapter, SYSTEM_CTX, op, {});
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** `describe`: where the install stands. Reads only. */
async function describeInstall(): Promise<Response> {
  const availability = currentGoogleSignInAvailability();
  if (availability.status !== "available") return json({ ok: true, availability });
  const [{ client: configured }, { run }] = await Promise.all([
    read<{ client: { clientId: string; configuredAt: string } | null }>("operator_oauth.get"),
    read<{ run: { unmanagedSignInClientId: string | null; finishedAt: string } | null }>(
      "users.operator_access_run",
    ),
  ]);
  // The secret's resource name is the admin's business; the CLI needs the
  // links and the redirect URI.
  const { secretResource: _secretResource, ...shown } = availability;
  return json({
    ok: true,
    availability: shown,
    client: configured,
    unmanagedClient:
      !configured && run?.unmanagedSignInClientId
        ? { clientId: run.unmanagedSignInClientId, seenAt: run.finishedAt }
        : null,
  });
}

export const POST: RequestHandler = async ({ request }) => {
  const refusal = await internalAuthRefusal(request, SCOPE);
  if (refusal) return refusal;
  let parsed: z.infer<typeof body>;
  try {
    const r = body.safeParse(await request.json());
    if (!r.success) return refuse(400, `invalid body: ${r.error.message}`);
    parsed = r.data;
  } catch {
    return refuse(400, "body is not valid JSON");
  }
  if (parsed.action === "describe") return describeInstall();

  const availability = currentGoogleSignInAvailability();
  if (availability.status !== "available") {
    return refuse(
      409,
      availability.status === "needs-upgrade" ? availability.nextStep : availability.reason,
    );
  }
  const input = googleSignInClientInputSchema.safeParse({
    clientId: parsed.clientId,
    clientSecret: parsed.clientSecret,
    consentConfirmed: parsed.consentConfirmed,
    reLoginConfirmed: parsed.action === "set",
  });
  if (!input.success) {
    // Zod's messages name the field and the expected shape, never the value.
    return refuse(
      400,
      input.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    );
  }
  const deps = googleSignInConfigureDeps();
  if (parsed.action === "check") {
    const r = await preflightGoogleSignInClient(availability, input.data, deps);
    return json({
      ok: true,
      passed: r.ok,
      checks: r.checks,
      ...(r.ok ? {} : { error: r.error, nextStep: r.nextStep }),
    });
  }
  const { adapter, registry } = getQueryContext();
  const r = await saveGoogleSignInClient(
    registry,
    adapter,
    SYSTEM_CTX,
    availability,
    input.data,
    deps,
    `${SOURCE} by gcloud account ${parsed.requestedBy} (self-asserted)`,
  );
  return json(
    r.ok
      ? { ok: true, stored: true, checks: r.checks, allOk: r.checks.every((c) => c.ok) }
      : {
          ok: true,
          stored: false,
          step: r.step,
          error: r.error,
          nextStep: r.nextStep,
          checks: r.checks ?? [],
        },
  );
};
