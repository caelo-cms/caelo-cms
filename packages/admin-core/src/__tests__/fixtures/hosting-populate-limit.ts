// SPDX-License-Identifier: MPL-2.0

/**
 * #2034 — Firebase Hosting refuses a `populateFiles` request that names
 * more than {@link HOSTING_POPULATE_MAX} files ("a maximum of 1000 file
 * hashes in each API request", Hosting REST deploy guide). Every fake of
 * Hosting refuses it the same way, so code that names a whole version in
 * one request fails in any test with more files, as it fails against
 * Hosting. The limit is Hosting's, stated here on purpose instead of
 * read from the publisher's batch size: a fake that followed the code
 * under test would accept whatever that code sends.
 */

/** Most files Hosting takes in one `populateFiles` request. */
export const HOSTING_POPULATE_MAX = 1000;

/** Why Hosting refuses a `populateFiles` request naming `files`, or null when it takes it. */
export function populateRefusal(
  files: Readonly<Record<string, string>> | undefined,
): string | null {
  const count = Object.keys(files ?? {}).length;
  return count > HOSTING_POPULATE_MAX
    ? `populateFiles named ${count} files; Hosting takes at most ${HOSTING_POPULATE_MAX} per request`
    : null;
}

/** The 400 a fetch-level fake answers with for {@link populateRefusal}, or null when Hosting takes `files`. */
export function populateRefusalResponse(
  files: Readonly<Record<string, string>> | undefined,
): Response | null {
  const message = populateRefusal(files);
  if (message === null) return null;
  return new Response(
    JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT", message } }),
    { status: 400 },
  );
}
