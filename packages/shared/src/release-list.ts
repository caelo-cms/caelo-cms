// SPDX-License-Identifier: MPL-2.0

/**
 * The release list: Caelo's stable releases with their publish dates, as one
 * small file in the public registry next to the release manifests (#2021).
 *
 * Why it exists: the admin's release check asks GitHub's API, which answers
 * 60 unauthenticated requests an hour per address. A Cloud Run admin leaves
 * through addresses it shares with other Google Cloud customers, so GitHub
 * refuses the check whenever the others have used the hour up. GitHub's raw
 * and download hosts limit unauthenticated requests per address too. The
 * registry does not, and every install already reads the release manifests
 * from it. So the release check reads this list when GitHub does not answer.
 *
 * `release-list.yml` writes it after a release is published
 * (scripts/release-list.ts), from GitHub's own list and through
 * {@link releaseListFromGitHub}, the function the release check reads
 * GitHub's answer with. Both sources therefore name the same releases.
 *
 * Discovery only, like GitHub's answer: nothing here is signed. A release
 * the list names installs only through its signed manifest, which the update
 * job verifies. A registry that lies can hide a release or misdate one (an
 * automatic install's soak period counts from that date, as it does from
 * GitHub's `published_at`); it cannot add one that verifies.
 */

import { z } from "zod";
import {
  isTransientStatus,
  OciManifestSchema,
  RELEASE_MANIFEST_REGISTRY,
  type ReleaseArtifactDeps,
  type ReleaseArtifactError,
  sha256Digest,
} from "./release-manifest.js";
import { isNewerVersion } from "./version.js";

/** At most this many releases in one list, newest first. */
export const RELEASE_LIST_MAX = 30;
/** The newest release's notes are an excerpt; the full notes stay on GitHub. */
export const RELEASE_LIST_NOTES_MAX_CHARS = 20_000;
/** Repository path of the list artifact inside {@link RELEASE_MANIFEST_REGISTRY}. */
export const RELEASE_LIST_REPOSITORY = "caelo-website/caelo-cms-images/release-list";
/** The one tag the list is pushed to; every release moves it. */
export const RELEASE_LIST_TAG = "stable";
/** OCI artifact type + layer media type of the pushed list. */
export const RELEASE_LIST_ARTIFACT_TYPE = "application/vnd.caelo.release-list.v1";
export const RELEASE_LIST_MEDIA_TYPE = "application/vnd.caelo.release-list.v1+json";
/** A list of 30 releases with one release's notes is a few kilobytes. */
const RELEASE_LIST_MAX_BYTES = 1_048_576;

/** A stable SemVer version (no pre-release part, no leading v). */
const STABLE_VERSION = /^\d+\.\d+\.\d+$/;

/**
 * A publish date as GitHub writes it (`2026-12-15T16:24:58Z`). Anything else
 * is no date: the check casts the newest one to a timestamp, and the
 * scheduler counts the soak period from it, where a string that is no date
 * would count as a soak period already over.
 */
const PublishedAtSchema = z.iso.datetime().max(100);

/** An `https:` address. The admin links to it, so `javascript:` and the like are refused. */
function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/** One stable release, as the release check reads it. */
export const ReleaseListEntrySchema = z.object({
  version: z.string().regex(STABLE_VERSION, "expected a stable version without a leading v"),
  /** When GitHub published the release (ISO 8601, UTC); null when GitHub named no date. */
  publishedAt: PublishedAtSchema.nullable(),
  /**
   * The release's page on GitHub, an `https:` address. The admin renders it
   * as a link, and the list is not signed, so nothing else passes.
   */
  url: z.string().min(1).max(2000).refine(isHttpsUrl, "expected an https address").nullable(),
  /** The release notes. Only the newest release carries them. */
  notes: z.string().min(1).max(RELEASE_LIST_NOTES_MAX_CHARS).nullable(),
});
export type ReleaseListEntry = z.infer<typeof ReleaseListEntrySchema>;

/**
 * Zod schema of `release-list.json` (listVersion 1). Unknown keys are
 * stripped, not refused: installs of every release since this one read the
 * same file, so a later field must not make an older reader fail.
 */
export const ReleaseListSchema = z.object({
  listVersion: z.literal(1),
  /** When the list was written (ISO 8601). */
  generatedAt: z.string().min(1).max(100),
  /** Newest first; at least one. */
  releases: z.array(ReleaseListEntrySchema).min(1).max(RELEASE_LIST_MAX),
});
export type ReleaseList = z.infer<typeof ReleaseListSchema>;

/** One entry of GitHub's releases list, as far as the list reads it. */
interface GitHubListedRelease {
  readonly tag_name?: unknown;
  readonly html_url?: unknown;
  readonly body?: unknown;
  readonly published_at?: unknown;
  readonly draft?: unknown;
  readonly prerelease?: unknown;
}

/**
 * The stable releases in GitHub's answer, newest first.
 *
 * `json` is what `GET /repos/<owner>/<repo>/releases` answered, or the one
 * release object `/releases/latest` answers. Drafts and pre-releases are
 * left out: they never install automatically and are not what Settings →
 * Updates offers. A tag that is no plain version is not a Caelo release.
 * Newest is by version, not by list position: a fix released for an older
 * line later than a newer release must not become "the newest". A publish
 * date that is no ISO date and a page address that is not `https:` become
 * null (the scheduler then reports the date as unknown and does not count a
 * soak period; the page shows no link).
 *
 * @returns at most {@link RELEASE_LIST_MAX} entries; empty when the answer
 *   names no stable release
 */
export function releaseListFromGitHub(json: unknown): ReleaseListEntry[] {
  const listed = (Array.isArray(json) ? json : [json]) as (GitHubListedRelease | null)[];
  const stable = listed
    .filter(
      (r): r is GitHubListedRelease =>
        r !== null &&
        typeof r === "object" &&
        r.draft !== true &&
        r.prerelease !== true &&
        typeof r.tag_name === "string",
    )
    .map((r) => ({ r, version: (r.tag_name as string).replace(/^v/, "") }))
    .filter((x) => STABLE_VERSION.test(x.version));
  stable.sort((a, b) => (isNewerVersion(b.version, a.version) ? 1 : -1));
  return stable.slice(0, RELEASE_LIST_MAX).map(({ r, version }, i) => ({
    version,
    publishedAt: PublishedAtSchema.safeParse(r.published_at).success
      ? (r.published_at as string)
      : null,
    url:
      typeof r.html_url === "string" && r.html_url.length <= 2000 && isHttpsUrl(r.html_url)
        ? r.html_url
        : null,
    notes:
      i === 0 && typeof r.body === "string" && r.body !== ""
        ? r.body.slice(0, RELEASE_LIST_NOTES_MAX_CHARS)
        : null,
  }));
}

/**
 * Parse list bytes against {@link ReleaseListSchema}.
 *
 * @returns the list, or a plain-words problem
 */
export function parseReleaseList(
  bytes: Uint8Array,
): { readonly ok: true; readonly list: ReleaseList } | { readonly ok: false; message: string } {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { ok: false, message: "the release list is not valid JSON" };
  }
  const parsed = ReleaseListSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      message: `the release list does not have the expected shape (${issue ? `${issue.path.join(".") || "list"}: ${issue.message}` : "unknown"})`,
    };
  }
  return { ok: true, list: parsed.data };
}

export type ReleaseListResult =
  | { readonly ok: true; readonly list: ReleaseList }
  | { readonly ok: false; readonly error: ReleaseArtifactError };

const failed = (error: ReleaseArtifactError): ReleaseListResult => ({ ok: false, error });

/**
 * Read a response body of at most `max` bytes; null when it is longer. Read
 * in pieces and stopped at the bound, so a registry that sends no
 * `Content-Length`, or a wrong one, cannot make the reader buffer more.
 */
async function readBounded(res: Response, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (res.body === null) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Fetch the release list from the registry: the artifact tagged
 * {@link RELEASE_LIST_TAG}, its release-list layer checked against its
 * content digest and its schema.
 *
 * The artifact must hold exactly one layer of {@link RELEASE_LIST_MEDIA_TYPE}.
 * Layers of other types are ignored, for the reason unknown keys are: a later
 * writer may add one (a signature bundle, as the release manifest carries),
 * and the installs that read the list with this code must still get it.
 *
 * @param deps - `repository` defaults to {@link RELEASE_LIST_REPOSITORY}
 */
export async function fetchReleaseList(deps: ReleaseArtifactDeps): Promise<ReleaseListResult> {
  const base = `https://${deps.registry ?? RELEASE_MANIFEST_REGISTRY}/v2/${deps.repository ?? RELEASE_LIST_REPOSITORY}`;
  const status = (code: number, message: string): ReleaseListResult =>
    failed(
      isTransientStatus(code)
        ? { code: "registry", message: `${message}; try again later.`, transient: true }
        : { code: "registry", message },
    );
  try {
    const res = await deps.fetch(`${base}/manifests/${RELEASE_LIST_TAG}`, {
      headers: { Accept: "application/vnd.oci.image.manifest.v1+json" },
    });
    if (!res.ok) {
      return status(
        res.status,
        `the registry at ${base} could not serve the release list (HTTP ${res.status})`,
      );
    }
    const artifact = OciManifestSchema.safeParse(await res.json());
    if (!artifact.success) {
      return failed({
        code: "artifact-shape",
        message: `not an OCI manifest: ${artifact.error.message}`,
      });
    }
    if (artifact.data.artifactType !== RELEASE_LIST_ARTIFACT_TYPE) {
      return failed({
        code: "artifact-shape",
        message: `artifactType is ${artifact.data.artifactType ?? "(none)"}, expected ${RELEASE_LIST_ARTIFACT_TYPE}`,
      });
    }
    const layers = artifact.data.layers.filter((l) => l.mediaType === RELEASE_LIST_MEDIA_TYPE);
    const [layer] = layers;
    if (layers.length !== 1 || !layer) {
      return failed({
        code: "artifact-shape",
        message: `the artifact must hold exactly one layer of type ${RELEASE_LIST_MEDIA_TYPE}, it holds ${layers.length}`,
      });
    }
    const blob = await deps.fetch(`${base}/blobs/${layer.digest}`);
    if (!blob.ok) return status(blob.status, `blob ${layer.digest}: HTTP ${blob.status}`);
    const bytes = await readBounded(blob, RELEASE_LIST_MAX_BYTES);
    if (bytes === null) {
      return failed({
        code: "artifact-shape",
        message: `the release list is larger than the ${RELEASE_LIST_MAX_BYTES} bytes a list may have`,
      });
    }
    const actual = await sha256Digest(bytes);
    if (actual !== layer.digest) {
      return failed({
        code: "blob-digest",
        message: `blob content does not match its digest (${layer.digest} expected, ${actual} served): the registry or a proxy altered it`,
      });
    }
    const parsed = parseReleaseList(bytes);
    if (!parsed.ok) return failed({ code: "artifact-shape", message: parsed.message });
    return parsed;
  } catch (e) {
    return failed({
      code: "registry",
      message: `registry unreachable: ${e instanceof Error ? e.message : String(e)}`,
      transient: true,
    });
  }
}
