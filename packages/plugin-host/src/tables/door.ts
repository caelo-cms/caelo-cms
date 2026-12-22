// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 (amendment 2) — the door limit of a collect or both table:
 * the gateway counts its visitor inserts per environment and UTC day
 * (`plugin_table_door_counts` in that environment's database) and refuses
 * an insert beyond `dailyCap`. Nothing is written then. The admin still
 * collects every row that came in, and plugin health shows when the door
 * closed (`cap-reached`).
 */

/** The words a visitor gets when a table's door is closed for the day. */
export const TOO_MANY_TODAY_MESSAGE =
  "There have been too many submissions today. Please try again tomorrow.";

/**
 * A visitor insert refused at the door. Named `PublicOperationError`, so
 * it is never logged as a plugin fault; `code` tells it apart, and
 * dispatch answers it as `TooManyToday` (the gateway's 429).
 */
export class TooManyTodayError extends Error {
  override readonly name = "PublicOperationError";
  readonly code = "too-many-today" as const;

  constructor(
    readonly pluginSlug: string,
    readonly table: string,
  ) {
    super(TOO_MANY_TODAY_MESSAGE);
  }
}

/** Whether `e` is a {@link TooManyTodayError} (also across bundles). */
export function isTooManyTodayError(e: unknown): e is TooManyTodayError {
  return (
    e instanceof Error &&
    e.name === "PublicOperationError" &&
    (e as { code?: unknown }).code === "too-many-today"
  );
}
