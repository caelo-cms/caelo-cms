// SPDX-License-Identifier: MPL-2.0

/**
 * Mail addresses as the framework counts them (epic #1893 part C): one
 * spelling per address, and a SHA-256 of it wherever a ledger or the
 * staging team list keeps a recipient, so no ledger holds an address.
 */

import { createHash } from "node:crypto";
import { MAIL_RECIPIENT_MAX, MAIL_RECIPIENT_RE } from "@caelo-cms/plugin-sdk";

/**
 * Normalise an address the way the outbox and the delivery caps count it:
 * Unicode NFC, trimmed, lower case. Two spellings of one address are one
 * recipient.
 */
export function normaliseMailAddress(address: string): string {
  return address.normalize("NFC").trim().toLowerCase();
}

/** SHA-256 (hex) of the normalised address: how ledgers and the staging team list hold a recipient. */
export function mailRecipientHash(address: string): string {
  return createHash("sha256").update(normaliseMailAddress(address)).digest("hex");
}

/** The normalised address, or null when it is not one deliverable address. */
export function deliverableAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const address = normaliseMailAddress(value);
  return address.length <= MAIL_RECIPIENT_MAX && MAIL_RECIPIENT_RE.test(address) ? address : null;
}
