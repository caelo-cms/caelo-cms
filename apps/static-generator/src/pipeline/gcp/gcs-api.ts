// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the pipeline's Google Cloud Storage
 * side, and nothing of the generator beside it
 * (`@caelo-cms/static-generator/gcs`): the objects client the admin's run
 * store uses, and the `gs` transport a render task registers
 * (`docs/dev/render-job.md`). A render task loads this, so nothing here
 * imports the admin or a database.
 */

export {
  type ByteRange,
  defaultGcsDeps,
  type GcsDeps,
  GcsError,
  type GcsObjects,
  type GcsWriteMetadata,
  gcsObjects,
  gsUrl,
  metadataAccessToken,
  parseGsUrl,
} from "./gcs-objects.js";
export { gcsTransport, PIPELINE_BUCKET_ENV_VAR } from "./gcs-transport.js";
