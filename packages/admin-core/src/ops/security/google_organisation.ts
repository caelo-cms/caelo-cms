// SPDX-License-Identifier: MPL-2.0

/**
 * The install's Google organisation domain as a verified IAP sign-in proved
 * it (migration 1191, security/organisation-proof.ts). The identity gate
 * goes by it when the provisioner recorded no organisation
 * (security/identity-gate.ts).
 *
 * Written once, only by the system, only with a domain the admin proved
 * from IAP's signed assertion: at /setup (users.create_first_owner) or when
 * an Owner confirms it under Settings → Google sign-in
 * ({@link recordGoogleOrganisationOp}). The proof is the route's: these ops
 * check that what they are handed is consistent (the domain is the asserted
 * account's, and no consumer domain), and audit the write.
 */

import { defineOperation, type TransactionRunner } from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit, SYSTEM_ACTOR_ID } from "../../audit.js";
import { emailDomain, isConsumerEmailDomain } from "../../security/identity-gate.js";

/** A proven organisation, as the ops take it (organisation-proof.ts `proven`). */
export const provenOrganisationSchema = z
  .object({
    domain: z
      .string()
      .max(253)
      .regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/),
    assertedEmail: z.string().email().max(320),
  })
  .strict()
  .refine((o) => emailDomain(o.assertedEmail) === o.domain, {
    message: "the domain must be the asserted account's email domain",
  })
  .refine((o) => !isConsumerEmailDomain(o.domain), {
    message: "a public mail service's domain is never an organisation's",
  });

/**
 * Write the proven organisation (no-op when one is recorded already: the
 * first proof stands) and audit it. Runs in the caller's transaction as the
 * system (the table's write policy).
 *
 * @returns whether this call recorded it
 */
export async function writeProvenOrganisation(
  tx: TransactionRunner,
  requestId: string,
  proven: z.infer<typeof provenOrganisationSchema>,
): Promise<boolean> {
  const rows = (await tx.execute(sql`
    INSERT INTO google_organisation_record (id, domain, asserted_email)
    VALUES (true, ${proven.domain}, ${proven.assertedEmail.toLowerCase()})
    ON CONFLICT (id) DO NOTHING
    RETURNING domain
  `)) as unknown as { domain: string }[];
  const recorded = rows.length > 0;
  await recordAudit(tx, {
    actorId: SYSTEM_ACTOR_ID,
    requestId,
    operation: "google_organisation.record",
    input: proven,
    succeeded: recorded,
    resultSummary: recorded
      ? `Google organisation domain ${proven.domain} recorded from the verified IAP sign-in of ${proven.assertedEmail}`
      : "a Google organisation domain was recorded before; kept",
  });
  return recorded;
}

/** `google_organisation.get` — the proven domain, for Settings → Google sign-in. */
export const getGoogleOrganisationOp = defineOperation({
  name: "google_organisation.get",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({
    record: z
      .object({ domain: z.string(), assertedEmail: z.string(), recordedAt: z.string() })
      .nullable(),
  }),
  handler: async (_ctx, _input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT domain, asserted_email AS "assertedEmail", recorded_at::text AS "recordedAt"
      FROM google_organisation_record WHERE id LIMIT 1
    `)) as unknown as { domain: string; assertedEmail: string; recordedAt: string }[];
    return ok({ record: rows[0] ?? null });
  },
});

/**
 * `google_organisation.record` — record the organisation an Owner's own
 * verified IAP sign-in proved (Settings → Google sign-in, on an install set
 * up before /setup recorded it).
 */
export const recordGoogleOrganisationOp = defineOperation({
  name: "google_organisation.record",
  readScope: "request",
  // Why system-only: the proof is the route's verification of IAP's signed
  // assertion for the requesting Owner (organisation-proof.ts); no actor may
  // hand in a domain of its own.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({ organisation: provenOrganisationSchema }).strict(),
  output: z.object({ recorded: z.boolean() }),
  handler: async (ctx, input, tx) =>
    ok({ recorded: await writeProvenOrganisation(tx, ctx.requestId, input.organisation) }),
});
