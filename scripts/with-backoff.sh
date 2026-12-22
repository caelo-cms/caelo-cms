#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
#
# Runs a command until it succeeds, waiting twice as long after each failure.
#
#   bash scripts/with-backoff.sh cosign sign --yes "${IMAGE}@${DIGEST}"
#   digest="$(bash scripts/with-backoff.sh oras resolve "${IMAGE}:${TAG}")"
#
# Why: the release workflows sign with Sigstore's public-good instance
# (Fulcio + Rekor), and an intermittent Rekor outage failed every image job
# of v0.12.30 and v0.12.31 ("status 500: unexpected result from transparency
# log"). cosign retries a Rekor upload once on its own and has no flag to
# retry longer. A version GHCR already carries is spent (RELEASING.md), so a
# few minutes of waiting is far cheaper than losing the release. Only wrap
# commands that are safe to repeat: signing the same digest or blob again
# adds one more signature over the same content, and tagging or reading a
# registry is idempotent.
#
# Defaults: 8 attempts, waiting 15, 30, 60, 120, 120, 120 and 120 seconds in
# between (585 s, about 10 minutes). BACKOFF_ATTEMPTS, BACKOFF_FIRST_DELAY
# and BACKOFF_MAX_DELAY (seconds) override them.
#
# stdout carries only the command's stdout from the attempt that succeeded,
# so a caller can capture it. Everything else goes to stderr: the command's
# stderr, a failed attempt's output, and a `::warning::` annotation per
# failed attempt with its last line (the error); the last one an
# `::error::`. A command that cannot run at all (exit 126 or 127: missing or
# not executable) fails at once, since waiting cannot fix it. The exit
# status is the command's last one.

set -uo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: with-backoff.sh <command> [args...]" >&2
  exit 2
fi

# The annotation names the command by its first two words ("cosign sign").
name="${*:1:2}"
attempts="${BACKOFF_ATTEMPTS:-8}"
delay="${BACKOFF_FIRST_DELAY:-15}"
max_delay="${BACKOFF_MAX_DELAY:-120}"

out="$(mktemp)"
err="$(mktemp)"
trap 'rm -f "${out}" "${err}"' EXIT

# A workflow command's message must not break the annotation it sits in.
annotation_text() {
  local text="${1//'%'/%25}"
  text="${text//$'\r'/%0D}"
  printf '%s' "${text//$'\n'/%0A}"
}

last_line() {
  grep -v '^[[:space:]]*$' "$1" | tail -n 1
}

attempt=1
while :; do
  "$@" >"${out}" 2>"${err}"
  status=$?
  if [ "${status}" -eq 0 ]; then
    cat "${err}" >&2
    cat "${out}"
    if [ "${attempt}" -gt 1 ]; then
      echo "with-backoff: ${name} succeeded on attempt ${attempt} of ${attempts}" >&2
    fi
    exit 0
  fi
  cat "${out}" "${err}" >&2
  error="$(last_line "${err}")"
  error="${error:-$(last_line "${out}")}"
  message="${name} failed (exit ${status}) on attempt ${attempt} of ${attempts}: ${error:-no output}"
  if [ "${status}" -eq 126 ] || [ "${status}" -eq 127 ]; then
    echo "::error::$(annotation_text "${message}"); it cannot run, not retrying" >&2
    exit "${status}"
  fi
  if [ "${attempt}" -ge "${attempts}" ]; then
    echo "::error::$(annotation_text "${message}"); giving up" >&2
    exit "${status}"
  fi
  echo "::warning::$(annotation_text "${message}"); retrying in ${delay} s" >&2
  sleep "${delay}"
  delay=$((delay * 2 > max_delay ? max_delay : delay * 2))
  attempt=$((attempt + 1))
done
