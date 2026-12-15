// SPDX-License-Identifier: MPL-2.0

/**
 * The one-line summaries Settings → Plugins shows under a plugin: what it
 * asks visitors to consent to, the admin pages it adds and its live-editor
 * toolbar items, so the Owner sees what an activation adds before approving.
 *
 * Each line carries the entry's identity from the manifest as `key` (purpose
 * key, panel slug, toolbar item id — the manifest schema refuses duplicates
 * of each), never the display text: two entries may share a title and
 * permission, and a keyed `{#each}` over text would throw a duplicate-key
 * error and take the whole settings page down.
 */

/** One summary line, keyed by the manifest entry it describes. */
export interface ManifestLine {
  readonly key: string;
  readonly text: string;
}

/** The array at `field` of a stored manifest, or [] when absent or malformed. */
function entriesOf(manifestJson: unknown, field: string): Record<string, unknown>[] {
  if (manifestJson === null || typeof manifestJson !== "object") return [];
  const raw = (manifestJson as Record<string, unknown>)[field];
  if (!Array.isArray(raw)) return [];
  return raw.filter((e): e is Record<string, unknown> => e !== null && typeof e === "object");
}

/** What the manifest asks visitors to consent to, one line per purpose. */
export function consentPurposeLines(manifestJson: unknown): ManifestLine[] {
  return entriesOf(manifestJson, "consentPurposes").map((p) => {
    const cookies = Array.isArray(p.cookies)
      ? p.cookies.map((c: { name?: unknown }) => String(c?.name ?? "")).join(", ")
      : "";
    return {
      key: String(p.key),
      text: `${String(p.key)} — ${String(p.category)}${cookies ? ` (${cookies})` : ""}`,
    };
  });
}

/** The admin pages the manifest declares and who may open them. */
export function adminPanelLines(manifestJson: unknown): ManifestLine[] {
  return entriesOf(manifestJson, "adminPanels").map((p) => ({
    key: String(p.slug),
    text: `${String(p.title)} (needs ${String(p.permission)})`,
  }));
}

/**
 * #1990 — the documents on other websites the manifest asks Caelo to fetch,
 * one line per source: the address, how often, how much, and what happens to
 * the plugin's table. The Owner approves exactly these with `external_data`.
 */
export function externalSourceLines(manifestJson: unknown): ManifestLine[] {
  return entriesOf(manifestJson, "externalSources").map((s) => {
    const megabytes = typeof s.maxBytes === "number" ? (s.maxBytes / 1_000_000).toFixed(1) : "?";
    const keeps =
      s.mode === "append"
        ? `adds and changes entries of its table "${String(s.fills)}" and never removes one`
        : `keeps its table "${String(s.fills)}" equal to it, so entries the document drops are removed`;
    return {
      key: String(s.name),
      text: `${String(s.description)} Caelo fetches ${String(s.url)} on the schedule "${String(s.schedule)}" (up to ${megabytes} MB and ${String(s.maxRows)} entries) and ${keeps}.`,
    };
  });
}

/** The live-editor toolbar items the manifest declares and who sees them. */
export function toolbarItemLines(manifestJson: unknown): ManifestLine[] {
  return entriesOf(manifestJson, "editorToolbar").map((p) => ({
    key: String(p.id),
    text: `${String(p.title)} (needs ${String(p.permission)})`,
  }));
}
