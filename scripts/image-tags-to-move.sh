#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
#
# Prints the moving image tags this run may set, space-separated, from the
# ref in GITHUB_REF:
#
#   refs/heads/main         -> main
#   refs/tags/vX.Y.Z        -> X.Y and latest, each only if this is the newest
#                              stable release tag (of its X.Y line, for X.Y)
#   refs/tags/vX.Y.Z-<pre>  -> nothing: a pre-release has no moving tags
#
# Never backwards: a re-run of an older release must not take `:latest` or
# `:X.Y` back to it. "Newest" means the newest stable `v*` git tag, and spent
# releases count: while a spent v0.12.31 is the newest tag, a re-run of
# v0.12.29 leaves `:latest` alone, and only v0.12.32 moves it. The tag
# listing retries a transient failure (with-backoff.sh); if it still fails,
# or this run's own tag is not listed, the script fails and nothing moves.
# Notices go to stderr, the tags to stdout.

set -euo pipefail

here="$(dirname "$0")"

case "${GITHUB_REF:-}" in
  refs/heads/main)
    echo main
    exit 0
    ;;
  refs/tags/v*) ;;
  *)
    echo "::error::images publish from main or a v* tag, not ${GITHUB_REF:-an unset GITHUB_REF}; no moving tag moves." >&2
    exit 1
    ;;
esac

version="${GITHUB_REF#refs/tags/v}"
if ! [[ "${version}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo ""
  exit 0
fi

if ! listing="$(bash "${here}/with-backoff.sh" git ls-remote --tags --refs origin 'refs/tags/v*')"; then
  echo "::error::could not list the release tags; no moving tag moves." >&2
  exit 1
fi
releases="$(sed -n 's#^.*refs/tags/v\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)$#\1#p' <<<"${listing}")"
if ! grep -qxF "${version}" <<<"${releases}"; then
  echo "::error::v${version} is not among the stable release tags; no moving tag moves." >&2
  exit 1
fi

line="${version%.*}"
newest_of_line="$(grep "^${line//./\\.}\." <<<"${releases}" | sort -V | tail -n 1)"
newest="$(sort -V <<<"${releases}" | tail -n 1)"

tags=""
if [ "${newest_of_line}" = "${version}" ]; then
  tags="${line}"
else
  echo "::notice:::${line} stays: v${newest_of_line} is a newer tag than v${version}." >&2
fi
if [ "${newest}" = "${version}" ]; then
  tags="${tags:+${tags} }latest"
else
  echo "::notice:::latest stays: v${newest} is a newer tag than v${version}." >&2
fi
echo "${tags}"
