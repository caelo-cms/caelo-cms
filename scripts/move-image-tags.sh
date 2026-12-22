#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
#
# Points tags at an image digest that is already signed, and checks each one.
#
#   bash scripts/move-image-tags.sh ghcr.io/caelo-cms/admin sha256:<64 hex> 0.12 latest
#
# The workflows call it only after the digest's signature verified, so a
# moving tag (`latest`, `<major>.<minor>`, `main`) never points at an
# unsigned image. `oras tag` puts the manifest it fetches by digest under
# each tag byte for byte, so the tag gets exactly the signed digest
# (`docker buildx imagetools create` may assemble a new index with a new,
# unsigned digest). Each tag is then read back and compared. Both registry
# calls retry a transient failure (with-backoff.sh); a tag that resolves to
# another digest fails at once.

set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "usage: move-image-tags.sh <image> <digest> [tag...]" >&2
  exit 2
fi

image="$1"
digest="$2"
shift 2
here="$(dirname "$0")"

if ! [[ "${digest}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "::error::not an image digest for ${image}: '${digest}'" >&2
  exit 1
fi

for tag in "$@"; do
  bash "${here}/with-backoff.sh" oras tag "${image}@${digest}" "${tag}" >/dev/null
  resolved="$(bash "${here}/with-backoff.sh" oras resolve "${image}:${tag}")"
  if [ "${resolved}" != "${digest}" ]; then
    echo "::error::${image}:${tag} resolves to ${resolved}, not the signed ${digest}" >&2
    exit 1
  fi
  echo "${image}:${tag} -> ${digest}"
done
