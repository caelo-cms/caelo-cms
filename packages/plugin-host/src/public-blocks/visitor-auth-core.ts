// SPDX-License-Identifier: MPL-2.0
//
// CLAUDE: do not regenerate this file. The visitor login core is locked
// from AI regeneration (CMS_REQUIREMENTS §14.9, CLAUDE.md §2). Epic #1893
// moved these primitives here, unchanged, so the block of manifest format 1
// (`visitor-auth.ts`) and of format 2 (`visitor-auth-tables.ts`) share one
// bound on concurrent hashes (maintainer approval of 2026-12-02, E5).

/**
 * The security primitives of the visitor login core (#1334, epic #763 E5):
 * bounded argon2id hashing, the dummy hash for unknown addresses, the
 * response-time floor against account enumeration, and session tokens.
 */

import {
  MAIL_RECIPIENT_RE,
  PublicOperationBusyError,
  VISITOR_EMAIL_MAX,
} from "@caelo-cms/plugin-sdk";

/** How long a session lasts. */
export const SESSION_DURATION_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
/** How long a password reset link works. */
export const PASSWORD_RESET_DURATION_MS = 1000 * 60 * 60; // 1 hour
/** How long a verification link works. */
export const EMAIL_VERIFICATION_DURATION_MS = 1000 * 60 * 60 * 48; // 48 hours

/**
 * #1334 (#763 H4) — argon2id with OWASP's minimum (19 MiB, t=2): each
 * hash takes about 19 MiB, bounded by {@link MAX_CONCURRENT_HASHES}.
 */
const ARGON2_PARAMS = { algorithm: "argon2id", memoryCost: 19_456, timeCost: 2 } as const;
const MAX_CONCURRENT_HASHES = 4;
/** A hash with the same parameters, verified for an unknown address (same time either way). */
export const DUMMY_PASSWORD_HASH =
  "$argon2id$v=19$m=19456,t=2,p=1$s911yW1V9p9TiQXBUecrFR4+8oAtRpgvXjZexn1Dja0$45Exl0ycV5zRzeUmKp3U2V8vpl7X2efLHsRlU8n3nwM";
/** Every answer of signup and the reset request waits this long (#763 M5). */
const ENUMERATION_FLOOR_MS = 300;

/** The address shape signup accepts (and the mail outbox delivers to). */
export function isDeliverableEmail(email: string): boolean {
  return email.length <= VISITOR_EMAIL_MAX && MAIL_RECIPIENT_RE.test(email);
}

let hashesInFlight = 0;

/** Test hook: how many hashes run right now in this process. */
export function argon2InFlight(): number {
  return hashesInFlight;
}

/**
 * At most {@link MAX_CONCURRENT_HASHES} argon2 hashes or verifies at once in
 * this process; a request beyond it is refused at once with `Busy` (503,
 * Retry-After) instead of queueing until the instance runs out of memory.
 */
export async function withHashSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (hashesInFlight >= MAX_CONCURRENT_HASHES) {
    throw new PublicOperationBusyError("auth: password hashing is at capacity");
  }
  hashesInFlight += 1;
  try {
    return await fn();
  } finally {
    hashesInFlight -= 1;
  }
}

/** Resolve no earlier than {@link ENUMERATION_FLOOR_MS} after `startedAt` (#763 M5). */
export async function answerAtFloor<T>(startedAt: number, value: T): Promise<T> {
  const wait = startedAt + ENUMERATION_FLOOR_MS - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  return value;
}

/** An argon2id hash of `password`. */
export function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, ARGON2_PARAMS);
}

/** Whether `password` matches `hash`. */
export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return Bun.password.verify(password, hash);
}

/** A fresh token: 32 random bytes, hex. */
export function makeToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The single answer of `signup` for every address (#763 M5). */
export const SIGNUP_ANSWER = Object.freeze({ awaitingVerification: true as const });
/** The single answer of `request_password_reset` for every address. */
export const RESET_REQUEST_ANSWER = Object.freeze({ issued: true as const });
