<!-- SPDX-License-Identifier: MPL-2.0 -->

# Releasing Caelo CMS

Caelo ships in **lockstep** — every workspace package, every container
image, and the `cms-provision` CLI all share one version number. One git
tag fans out into npm, GHCR, GCP Artifact Registry, and a GitHub Release
atomically.

This file is for maintainers cutting a release. Operators who want to
upgrade an existing install should read **["Upgrading"](#upgrading)**
at the bottom instead.

## At a glance

**One-button (preferred — no local checkout needed):** GitHub →
Actions → **release-cut** → *Run workflow* → pick `patch` / `minor` /
`major` (or an explicit `x.y.z`). The release is cut from `main` as it
is at that moment, **main stays open for merges the whole time**, and
**nothing is merged back** afterwards:

1. The real-AI live-edit suite (`e2e-livedit.yml`) must be green on that
   main commit. Main gets no real-AI run per push, so the cut dispatches
   one on `release-gate/<sha>` (a branch pinned to the commit, deleted
   afterwards) and waits for it. That run re-runs only the scenarios
   whose covered files (or the suite's harness) changed since their last
   green on main, or whose last green is older than 7 days, and carries
   the rest over (up to ~25 minutes and ~$5–15 of API spend when
   everything runs, a few minutes and no API spend when everything
   carries over). It is never stopped by the weekly real-AI budget, but
   its spend counts toward it. A green run from an earlier attempt on the
   same commit, or a PR run that ran every scenario on the same tree, is
   reused without a dispatch. A red run stops the cut; fix main and
   re-run release-cut (the re-run repeats only what was not green).
2. `scripts/release.ts` writes the release commit on top of it and tags
   it `vX.Y.Z`. The version it bumps from is the newest stable tag.
3. Before anything is pushed, the cut checks that commit: it may change
   only what the release script writes, and only version stamps in it
   (`scripts/release-commit.ts verify`), and lint, the lockstep check
   and the Power-MCP catalogue check must pass. A broken stamp fails the
   cut, not the published pipeline.
4. The tag is pushed and `release.yml` is dispatched on it.
5. When everything is published, `release.yml` moves the
   `release-latest` branch to the tag (stable releases only, never
   backwards). The Claude Code plugin is served from that branch.

### Release stamps live on the tag, never on main

Main is stamped with the **unreleased marker `0.0.0`** (`CAELO_VERSION`,
every `package.json`, `server.json`, the Claude Code plugin) and carries
no `CHANGELOG.md` and no `release-meta.json`. A release commit sets the
real version everywhere, adds the declaration and a `CHANGELOG.md` that
continues the previous tag's, and exists only on its tag. So:

- **Nothing on main names a version that must move per release.** The
  install buttons (README, docs, `cloudShellInstallUrl`) open the
  install repository's `main`, whose `run.sh` installs the newest stable
  release itself (npm `latest`, verified before it runs). The Claude
  Code marketplace (`.claude-plugin/marketplace.json`) serves the plugin
  from `release-latest`, so users get the newest release's exact
  mcp-server pin, which Anthropic's plugin directory requires (no
  `@latest`). If the plugin is listed in the directory, its tracked
  branch is `release-latest`.
- **The changelog and the release checks find the previous release by
  version** (`changelogBaseTag`, `previousStableTag`), never by ancestry: a
  tag is not on main's history.
- **Code built from main reports `0.0.0`** (dev images, local runs). That
  is the honest answer for unreleased code; every published artifact is
  built from a tag and carries its version.
- **Release notes** are the GitHub Releases (and `CHANGELOG.md` on each
  tag).
- Links that need ONE release keep naming it, because the target is the
  point: Settings → Updates' break-glass upgrade opens
  `release-v<target>` in the install repository (`cloudShellUpgradeUrl`),
  and `run.sh` there takes the version from the branch name.

`release.yml`'s gate runs the full test suite only when it has to. When
the tag is a pure release commit (step 3's check) on a main commit whose
`ci.yml` push run passed, the suite already ran on exactly this code, so
the gate runs lint, typecheck, the lockstep and catalogue checks and
skips the database bootstrap, migrations and tests (about 12 minutes).
Any other tag runs everything; a parent whose CI failed refuses the
release.

The same form carries the **release declaration** that gets signed into
the release manifest (see ["Release manifest"](#release-manifest)):
`security` + `advisories` for a security release,
`ack_contract_migrations` when the release carries destructive
migrations, `ack_infra_neutral` when infra-contract files changed
without an IAM/secret/resource change, `owner_action` when a commit is
breaking (see ["Owner action"](#owner-action)). These are checked first,
before the paid real-AI gate, so a refused declaration costs nothing.

One-time setup: CI needs the shipped-plugin manifest signing key
(release.ts re-signs the plugin manifests; the `TIER1` in the secret
and script names predates the single plugin model and is historical). The pair stored here IS the release
keypair from that point on — every published manifest verifies against
this public key, so it must be the ONE canonical pair, not an
arbitrary per-machine dev key. Source it from the team secrets
manager; extracting from a local `.caelo-dev-key` is only correct when
that file holds the canonical pair (the historical solo-maintainer
case, where every release so far was signed from it):

```bash
jq -r .privateKeyHex .caelo-dev-key | gh secret set CAELO_TIER1_PRIVATE_KEY
jq -r .publicKeyHex  .caelo-dev-key | gh variable set CAELO_TIER1_PUBLIC_KEY
```

To rotate: generate a fresh pair, update the secret + variable, and
ship a release so the manifests re-sign with the new key.

### A release that failed after the cut

The tag exists, but nothing was published when `release.yml` fails
before `publish-npm`. Delete the tag (`git push origin --delete vX.Y.Z`),
fix main, and cut again: the same version is cut fresh from the fixed
main. Never move a
tag by hand: a moved tag publishes a commit that the real-AI gate never
saw. Once npm or GHCR carry the version, it is spent; fix forward with
the next patch.

The image jobs push each image's version tag before they sign it, so a
release that fails at signing is spent too. Signing retries a Sigstore
outage (Fulcio or Rekor errors) for about 10 minutes before it gives up
(`scripts/with-backoff.sh`, each failed attempt annotated with its
error); when it still fails, check [status.sigstore.dev](https://status.sigstore.dev)
and cut the next patch once Sigstore is healthy.

The moving tags (`:latest`, `:X.Y`, in GHCR and the GCP Artifact
Registry) move in `release.yml`'s `image-tags` job: after the GitHub
Release, for all four services together, to the digests the image jobs
signed and verified. A release that fails anywhere before that, signing
included, leaves every service's `:latest` on the last published
release. The job retries transient registry and git errors; when it still
fails, the release is published all the same (installs and upgrades pin
digests from the signed release manifest), and re-running the failed
`image-tags` job moves the tags. They never go backwards: `:latest` moves
only for the newest stable `v*` git tag, `:X.Y` only for the newest
stable tag of its line, and spent tags count. While a spent v0.12.31 is
the newest tag, a re-run of v0.12.29 leaves `:latest` alone, and only
v0.12.32 moves it.

**Local flow (still works):**

```
git switch --detach origin/main     # main, stamped 0.0.0; tags fetched
bun scripts/release.ts patch        # bumps from the newest tag (or minor / major / x.y.z)
git push origin v0.2.1              # fires release.yml (images, npm, Release, release-latest)
```

The local flow skips the real-AI gate, and the tag push runs the full
`release.yml` gate when the release commit's parent has no green
`ci.yml` push run on main.

That's it. Everything below is the *why* + the one-time setup needed
before the first tag.

---

## What gets published per tag

| Surface | Tags emitted |
|---|---|
| **npm** (`@caelo-cms/shared`, `@caelo-cms/mcp-server`, `@caelo-cms/provisioning`) | `0.2.1` published with the right [dist-tag](https://docs.npmjs.com/cli/dist-tag) — `latest` for stable, `rc` / `beta` for pre-releases. Auth via [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers) (OIDC) — no `NPM_TOKEN` secret, no 2FA bypass, short-lived credential exchanged from GitHub's OIDC token at publish time. Provenance attestation via the same OIDC. |
| **GHCR** (`ghcr.io/caelo-cms/{admin,gateway,ops,mcp-auth-proxy}`) | `:0.2.1`, `:0.2`, `:latest` — a pre-release gets its version tag and the marker `:rc-<version>` only (no `:0.2`, no `:latest`). Each image is signed with cosign (keyless / OIDC) for verifiable provenance. Pushes to main add `:main` + `:main-<sha7>`, kept 7 days. Only the tags that never move (`:0.2.1`, `:rc-<version>`, `:main-<sha7>`) are pushed before signing; `:0.2` and `:latest` move after the GitHub Release (job `image-tags`), `:main` once every image of the main build signed and verified. |
| **GCP Artifact Registry** (`europe-west1-docker.pkg.dev/caelo-website/caelo-cms-images/{admin,gateway,ops,mcp-auth-proxy}`) | The release's GHCR tags, mirrored by `release-images.yml` for release builds only (#1558): releases and release candidates, never a push to main. A release candidate is deleted after 14 days by its `rc-` marker ([`docs/maintainer-public-registry-setup.md`](docs/maintainer-public-registry-setup.md), "Retention"). Cloud Run pulls from here (Cloud Run rejects `ghcr.io` directly). |
| **GitHub Release** | `v0.2.1` with the `## v0.2.1` stanza from `CHANGELOG.md` as the body. Marked `prerelease: true` when the version contains a hyphen. Carries `release-manifest.json` + its Sigstore bundle. |
| **Release manifest** (`ghcr.io/caelo-cms/release-manifest:0.2.1`, mirrored to the AR repo above; a release candidate's also as `:rc-<version>`) | OCI artifact: the signed manifest + its Sigstore bundle as two layers. See ["Release manifest"](#release-manifest). |
| **Release list** (`release-list:stable` in the AR repo above) | OCI artifact with one layer, `release-list.json`: the stable releases with their publish dates. One moving tag, rewritten by every release. Not signed: it names releases, and each one installs only through its signed manifest. See ["Release list"](#release-list). |
| **Official MCP Registry** (`io.github.caelo-cms/caelo`) | `packages/mcp-server/server.json` at the release version, published by the `publish-mcp-registry` job after npm is verified. Stable releases only. Auth via the workflow's GitHub OIDC token (`mcp-publisher login github-oidc`), so no org Owner logs in. The registry checks that the npm package carries `"mcpName": "io.github.caelo-cms/caelo"`. PulseMCP mirrors the registry. The package also ships `power-catalogue.json` (regenerated by `release.ts`, checked by the release gate), so directories that start the server without credentials see the full Power-MCP tool list. |

`ops` is the `caelo-ops` image (`packages/provisioning/Dockerfile.ops`):
the provisioning CLI with pinned Bun, Node, Pulumi, gcloud (+ beta) and
cosign, multi-arch (amd64 + arm64), non-root, entry point `caelo-ops`.
It is what Cloud Shell installs and the in-cloud upgrader job run
(epic #696); every tool download is checksum-verified at build time.
To bump a tool, change its version ARG and both per-arch sha256 values
in the same commit, citing the vendor checksum file in the PR.

All four happen in parallel from the single `git push --follow-tags`
that lands the release commit.

Before npm and the GitHub Release, `release.yml` runs the **real-GCP
upgrader smoke test** (`upgrader-smoke.yml`, #818) in gate mode: the
tag's signed manifest must verify, and the smoke install must cleanly
serve the release before it — which the maintainer installed there
through Settings → Updates (one click + password), the only update path.
After publishing, install the new release on the smoke install the same
way and run `upgrader-smoke` with mode `verify`; the next release's gate
depends on it. The repository variable `UPGRADER_SMOKE` must be
`required` or `off` (unset fails the release); setup and what to do when
it fails: [`docs/dev/upgrader-smoke.md`](docs/dev/upgrader-smoke.md).

---

## One-time setup

Before the first tag:

1. **Configure npm Trusted Publishing** for each publishable package
   (one-time per package). No long-lived token, no 2FA bypass.
   - For each of `@caelo-cms/shared`, `@caelo-cms/mcp-server` and
     `@caelo-cms/provisioning`:
     - Visit <https://www.npmjs.com/package/@caelo-cms/PACKAGE/access>
     - Scroll to **Trusted Publishers** → **Add Trusted Publisher**
     - Subject: **GitHub Actions**
     - Configuration:
       - **Organization or user**: `caelo-cms`
       - **Repository name**: `caelo-cms`
       - **Workflow filename**: `release.yml`
       - **Environment name**: leave blank
   - On publish, npm 11.5.1+ exchanges the GitHub OIDC token for a
     short-lived publish credential. The CI workflow already sets
     `permissions: id-token: write` and upgrades npm; nothing else
     to wire.
   - First-time publish for a brand-new package needs a one-time
     manual publish (or a temporary token) to create the package
     name; trusted publishing applies from the second release on.
     `shared`, `mcp-server` and `provisioning` were published in
     `0.1.x`. (`@caelo-cms/edge-router` was published from `0.10.23`
     until A/B routing left core in epic #676; it is deprecated on npm
     and no longer released.)
   - A new publishable workspace needs FOUR wire-ups or the release
     breaks at the verify gate (how v0.10.23 broke: `provisioning`
     depended on a then still-`private` workspace package, so the published
     tarball had an uninstallable dependency): `private: false` +
     dist build in its package.json, the publish matrix in
     `release.yml`, the verify loops in `release.yml`, and the npm
     Trusted Publisher config above.

2. **Generate a shipped-plugin signing key** (one per maintainer machine):
   ```bash
   bun apps/admin/scripts/sign-tier1-manifest.ts --new-key
   ```
   Persists to `.caelo-dev-key` (gitignored, mode 600). The release
   script re-signs every shipped plugin manifest using this key on
   each bump. For production releases, export
   `CAELO_TIER1_PRIVATE_KEY=<hex>` from your team secrets manager
   instead — the script picks that up over the local file.

3. **Make new GHCR packages public** (once per package). The first
   push of `ops` and `release-manifest` creates them as *private*
   GHCR packages; anonymous pulls (Cloud Shell, the upgrader, Compose)
   then fail. Open each under the org's Packages → Package settings →
   *Change visibility → Public*, and link it to this repository so the
   workflow token keeps package-admin on it (registry-retention.yml).

4. **Configure GCP Artifact Registry workload identity** (already done
   on `caelo-cms`; document here for fork operators):
   - In the GCP project `caelo-website`, set
     `GCP_PUBLIC_REGISTRY_WIF_PROVIDER`,
     `GCP_PUBLIC_REGISTRY_SA_EMAIL`,
     `GCP_PUBLIC_REGISTRY_PROJECT`,
     `GCP_PUBLIC_REGISTRY_REGION`,
     `GCP_PUBLIC_REGISTRY_REPO`
     as repository **vars** (not secrets). The release-images workflow
     mirrors GHCR → AR only when these are set; forks without them
     publish to GHCR only.

---

## Cutting a release

### 1. Decide the new version

Caelo follows SemVer 2.0:
- **patch**: bug fixes only, no schema migrations, no API changes.
- **minor**: new features, additive schema migrations (auto-applied
  by the migration runner), no breaking API changes.
- **major** (or pre-1.0 minor): breaking changes. Document the
  migration path in the release notes.

Before cutting, check that the region catalogues
(`packages/provisioning/src/region-data.ts`) still match the providers'
per-service region docs cited there, and refresh them if a provider
added or removed a needed service in a region (#607). The release has
no PR of its own to carry this checklist, so it is done before the cut.

### 2. Run the release script

```bash
# From main (stamped 0.0.0); the base is the newest stable tag, here v0.2.0:
bun scripts/release.ts patch       # → 0.2.1
bun scripts/release.ts minor       # → 0.3.0
bun scripts/release.ts major       # → 1.0.0
bun scripts/release.ts 0.5.3       # explicit version
bun scripts/release.ts 0.6.0-rc.1  # pre-release
bun scripts/release.ts patch --dry-run   # preview without writing

# Release declaration (signed into the release manifest):
bun scripts/release.ts patch --security --advisories GHSA-xxxx-xxxx-xxxx
bun scripts/release.ts minor --ack-contract-migrations
bun scripts/release.ts patch --ack-infra-neutral
bun scripts/release.ts minor --owner-action "Re-enter your email password in Settings → Email after the update."
bun scripts/release.ts patch --checks-only   # run the release checks, change nothing
```

What the script does, in order:
1. Refuses a checkout that is not stamped with the unreleased marker
   `0.0.0` (a release commit is never stacked on another), validates
   the new version is strictly greater than the newest stable tag and
   above every existing tag, then runs
   the release-cut checks (security advisories, migration lint, infra
   contract — see ["Release manifest"](#release-manifest)) and writes
   the declaration to `release-meta.json`. A failed check stops here,
   before anything is bumped.
2. Updates the `CAELO_VERSION` constant.
3. Walks every workspace `package.json` and bumps `"version"` to match,
   plus `server.json`, the Claude Code plugin (`plugin.json` and the
   exact mcp-server pin in `.mcp.json`), the Power-MCP catalogue and
   `bun.lock`.
4. Re-signs every shipped plugin manifest under
   `packages/plugins/<slug>/` with the dev key (or
   `CAELO_TIER1_PRIVATE_KEY` if set).
5. Generates a `## v<X.Y.Z>` changelog stanza from conventional
   commits since the changelog base (groups `feat:` / `fix:` /
   `refactor:` / `docs:` / `chore:` / `test:` / `other`; flags
   `feat!:` / `fix!:` as ⚠ BREAKING) and prepends it to that tag's
   `CHANGELOG.md` (main has none), so each tag carries the whole
   history. The base of a stable release is the previous stable
   release, so its notes, which Settings → Updates shows, cover
   everything its release candidates carried too. The base of a release
   candidate is the tag right before it (`changelogBaseTag`).
6. `git add` the bumped files + `git commit -m "chore(release): vX.Y.Z"`.
7. `git tag -a vX.Y.Z -m "Caelo vX.Y.Z"`.

### 3. Push the tag

```bash
git push origin vX.Y.Z
```

(release-cut does this for you.) This fires two parallel workflows:
- **`release.yml`** — the gate (lint + typecheck + lockstep, plus the
  test suite unless the parent's CI already ran it, see
  ["At a glance"](#at-a-glance)); npm-publishes every non-private
  `@caelo-cms/*` package with provenance; creates the GitHub Release
  with the changelog stanza; moves `release-latest` to the tag.
- **`release-images.yml`** — builds the admin, gateway, mcp-auth-proxy and ops images,
  pushes their version tags, signs with cosign, mirrors GHCR → GCP Artifact
  Registry, and hands the signed digests on.
- **`image-tags`** (job in `release.yml`, `image-tags.yml`) — after the
  GitHub Release, moves `:X.Y` and `:latest` of every image to the signed
  digests. Nothing waits for it.
- **`release-manifest`** (job in `release.yml`) — builds, signs and
  publishes the release manifest once the images exist.
- **`release-list`** (job in `release.yml`, `release-list.yml`) — after the
  GitHub Release, writes the list of stable releases to the public
  registry (["Release list"](#release-list)). Nothing waits for it.

Both bind their artifacts to the same git SHA — the release is
atomic.

### 4. Verify

After both workflows go green:
```bash
npm view @caelo-cms/provisioning version    # → X.Y.Z
docker pull ghcr.io/caelo-cms/admin:X.Y.Z   # → succeeds
gh release view vX.Y.Z                      # → shows the changelog
```

### 5. End-user docs

The end-user docs are pages in the Caelo CMS on
[caelo-cms.com/docs](https://caelo-cms.com/docs/), not repo files
(CLAUDE.md §10), so the release commit does not touch them. After every
successful `release` run,
`.github/workflows/docs-sync.yml` prepares the docs work for the new
stable release (pre-releases are skipped):

- the merged PRs since the previous stable release that carry the
  `user-facing` label, each with its `## User docs affected` section, plus
  the release notes, turned into chat messages for Caelo's AI
  (`scripts/docs-sync.ts`, `scripts/docs-sync-prompt.ts`);
- the public developer reference (Plugin SDK, Query API, provisioning CLI)
  generated from the release tag for `/docs/reference/`
  (`scripts/docs-reference.ts`). These pages are repo-owned: each says so,
  carries `owner: repo` and links its source at the tag. Fix them here,
  never in the CMS.

Both land in the run's `docs-sync-release-vX.Y.Z` artifact and job
summary. A user-facing PR without the section (or with it left blank)
fails the run and is named in the summary: add the section to that PR's
description and re-run the workflow (Actions → docs-sync → Run workflow,
mode `release`, the tag). Re-runs are safe; the output is deterministic.

`workflow_dispatch` with mode `seed` turns the `docs/cms-seed` branch
(`seed/*.md`, frontmatter `path:` + `title:`) into one message per page,
for the initial fill of the docs section.

**Sending is not wired yet.** The workflow cannot reach caelo-cms.com's
admin through Google IAP without weakening CLAUDE.md §11.B (gap and
proposal on #827). Until then, open a new chat on caelo-cms.com, paste
the messages from the artifact in order, review the chat's preview and
publish by click. Nothing is ever published by the workflow: once sending
lands, the drafts still wait on the chat's preview branch for the Owner.

Maintainer setup for the send step (once #827's IAP access exists):

1. On caelo-cms.com, `/settings/mcp` → **New token**, name `docs-sync`,
   scope `chat` (Caelo's own AI drafts the pages; the token cannot drive
   tools directly), with an AI-spend cap. Copy the bearer shown once.
2. In the GitHub repo, Settings → Environments → **New environment**
   `docs-sync`; deployment branches: `main` only; optionally required
   reviewers. Add the secret `CAELO_MCP_TOKEN` (the bearer) there — never
   as a repository secret.
3. Revoke and re-mint the token at `/settings/mcp` if it ever leaks; the
   audit trail of every docs turn is at `/settings/audit/<requestId>`.

The "Open in Cloud Shell" links on the docs pages (`/docs/`,
`/docs/quickstart/`, `/docs/install/google-cloud/`) name no version:
they open the install repository's `main` (`cloudShellInstallUrl`),
which installs the newest stable release, so a release never has to move
them.

---

## Release manifest

Every release ships one signed `release-manifest.json` (epic #696):

```json
{
  "manifestVersion": 1,
  "version": "0.11.0",
  "channel": "stable",
  "digests": { "admin": "sha256:…", "gateway": "sha256:…", "ops": "sha256:…", "mcp-auth-proxy": "sha256:…" },
  "platformDigests": { "admin": "sha256:…", "gateway": "sha256:…", "ops": "sha256:…", "mcp-auth-proxy": "sha256:…" },
  "minFromVersion": "0.10.0",
  "directFromVersion": "0.12.25",
  "infraContractVersion": 1,
  "rollConfigVersion": 4,
  "migrations": { "contract": false, "head": "0262_tool_approval_branch", "lastContractVersion": "0.10.42" },
  "security": false,
  "advisories": [],
  "ownerAction": "Nothing to do — Caelo handles this during the update."
}
```

`ownerAction` is present only on a release with a breaking commit (see
["Owner action"](#owner-action)); it is optional in the schema, so
`manifestVersion` stays 1 and older readers ignore it.

`platformDigests` (#1025) names the linux/amd64 platform manifest inside
each image index of `digests` — the form Cloud Run records for a serving
revision. The job reads it from each index fetched by digest. It is
optional in the schema too: manifests signed before it stay valid, and an
upgrader reading one of those lists the index itself from the mirror.

`mcp-auth-proxy` (#1328, the MCP-Auth-Proxy's own image) is optional in
`digests` and `platformDigests` for the same reason: manifests signed
before it name no proxy image and must still parse. The release script
refuses to build a manifest without it, so every new release signs it.

`release.yml`'s `release-manifest` job builds it after the images are
pushed (digests resolved from the version tags), re-runs every
release-cut check against `release-meta.json`, signs it with
`cosign sign-blob` (keyless, identity
`https://github.com/caelo-cms/caelo-cms/.github/workflows/release.yml@refs/tags/vX.Y.Z`),
pushes it as an OCI artifact to GHCR, mirrors it to the AR, and
verifies the mirror copy through the same library the upgrader uses
(`packages/provisioning/src/release-manifest.ts`). npm publishing and
the GitHub Release wait for it. Because the identity names the tag,
**release.yml must run on the tag ref**: a manual dispatch uses
`gh workflow run release.yml --ref vX.Y.Z -f tag=vX.Y.Z` (the job
refuses any other ref).

Verify one by hand:

```bash
gh release download vX.Y.Z -p 'release-manifest.json*'
cosign verify-blob --bundle release-manifest.json.sigstore.json \
  --certificate-identity https://github.com/caelo-cms/caelo-cms/.github/workflows/release.yml@refs/tags/vX.Y.Z \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  release-manifest.json
```

### Withdrawing a release

A release that turned out broken can be withdrawn from automatic
installs (#1910): installs with automatic updates take the newest release
whose soak period is over, which may be an older one than the newest. Add
it to `release-withdrawn.json` in a PR, with one sentence why:

```json
[{ "version": "0.12.22", "reason": "Search stopped answering on Cloud Run; 0.12.24 fixes it." }]
```

The next release signs the whole list into its manifest (`withdrawn`),
and from then on no install's scheduler queues the withdrawn release; the
Owner can still install it by hand. The cut refuses entries that are not
older than the release being cut, pre-releases and repeats, and refuses
removing an entry the previous release carried: the list only grows. Details: [`docs/dev/release-manifest.md`](./docs/dev/release-manifest.md#withdrawn-releases-withdrawn-1910).

### Security releases

`security: true` is the only thing that lets an Owner's "auto-install
security fixes" policy apply a release unattended, so it is hard to set:

- It comes **only** from the release-cut input `security` (or
  `release.ts --security`), together with `advisories` — a comma list
  of GHSA ids.
- The cut (and again `release.yml`, before signing) refuses unless every
  id resolves to a **published** GitHub Security Advisory of this repo
  (`GET /repos/caelo-cms/caelo-cms/security-advisories/<id>`, state
  `published`). Drafts do not count. CVE ids are not accepted — the
  GHSA carries the CVE.
- Advisories without `security`, or `security` without advisories, are
  refused.
- The manifest is signed by the release workflow, so a compromised
  admin or registry mirror cannot turn a normal release into a
  "security" one.

A security release must also be expand-only and keep the infra
contract. If it carries contract migrations or raises
`infraContractVersion`, the cut still succeeds (with a warning) and the
manifest still says `security: true` — but the upgrader treats it as
**manual**: it is never auto-installed, and the admin offers "Run in
Cloud Shell" with the reason (`assessAutoInstall` in
`release-manifest.ts`). The infra comparison is against the *installed*
contract version, so a bump in any skipped release counts too.

### Owner action

A breaking commit (`feat(x)!: …`, marked `⚠ BREAKING` in the release
notes) shows up in Settings → Updates as "Before you update: …". What
follows the colon is the release's `ownerAction`, one sentence of what
the Owner has to do (#868). It comes from the release-cut input
`owner_action` (`release.ts --owner-action "…"`), lands in
`release-meta.json` and is signed into the manifest; the admin's release
check reads it from there.

The cut (and again `release.yml`, before signing) refuses a release with
a breaking commit since the previous stable tag and no `owner_action`,
and refuses an `owner_action` on a release without one (the page would
never show it). There is no default: when the update itself applies the
change, say so — `Nothing to do — Caelo handles this during the update.`
One line, at most 300 characters.

### Contract migrations

Migrations are expand-only: the previous release's image must run on
the new schema. `scripts/migration-lint.ts` scans the SQL migrations
**added** since the previous stable tag for DROP TABLE / COLUMN /
SCHEMA / TYPE / VIEW / DOMAIN / SEQUENCE / FUNCTION, ALTER TYPE, RENAME
and ALTER COLUMN … TYPE (DROP POLICY / CONSTRAINT / INDEX / TRIGGER are
routine recreate patterns and not flagged — except a **UNIQUE** index or
constraint, named `*_uidx` / `*_unique` / `*_uniq` / `*_key`, that the
same migration does not recreate under that name: relaxing uniqueness
breaks the previous image's `ON CONFLICT` targets and lookups, rule
`drop-unique`). SQL inside `DO $$ … $$` /
function bodies is linted including its string literals, so
`EXECUTE 'DROP TABLE …'` counts. Any finding sets
`migrations.contract: true`, and the cut is refused unless
`ack_contract_migrations` (`--ack-contract-migrations`) acknowledges
it. Such a release is never auto-installed. Prefer shipping the
destructive step one release after the code stopped using the object.

Some breaks are semantic and no pattern sees them. A migration declares
itself contract with a line in its leading comment header (before the
first statement):

```sql
-- SPDX-License-Identifier: MPL-2.0
-- caelo:contract <why the previous image cannot run on this schema>
```

The reason is required (a bare marker fails the lint) and appears as a
`marked-contract` finding, so the cut's acknowledgement shows it.

When a contract migration only works on an install that already ran
the release with its expand half, it says so in the same header:

```sql
-- caelo:requires-earlier-run 0281_public_projection_outbox.sql
```

The migration runner (`packages/migrations/src/run-order.ts`) then
refuses the whole run, before applying anything, on an existing install
where an earlier run did not record that migration. An install that
skips the expand release cannot apply both halves at once, whichever
path upgrades it (in-cloud upgrader, `cms-provision upgrade`, the host
agent). The error tells the operator which release to install first. A
fresh database (nothing recorded) applies everything in one run. The
named migration must sort before the one naming it; a unit test checks
every shipped header.

`migrations.lastContractVersion` carries the newest contract release
forward (the release itself when it has contract migrations, else the
previous release's value, recorded in `release-meta.json` by
`release.ts` and re-derived by `release.yml`). An install below it that
would jump straight to a later release is also **manual**: skipping the
contract release does not make its destructive migrations safe.

```bash
bun scripts/migration-lint.ts               # since the previous stable tag
bun scripts/migration-lint.ts --since v0.10.30
```

### Infra contract

`INFRA_CONTRACT_VERSION` in `packages/provisioning/src/infra-contract.ts`
(the same number the upgrade's `needsConverge` checks) says which IAM bindings, secrets, service accounts and cloud resources
the release's images need. The upgrader job can only roll images, so an
install whose recorded value is lower installs the release through the
converge job instead (#819): the Owner clicks the same Update button, the
admin routes the release to `caelo-<env>-converge`, which runs the whole
upgrade (backup, converge, roll, health check, rollback) from the
release's own signed ops image as the install's `caelo-provisioner`.
Installs set up before contract 9 (which adds that job) take one last
converge from a terminal (Cloud Shell / CLI); `./run.sh upgrade` stays
the break-glass path for when the job itself cannot run.

**Bump it by one** in any release whose stacks or upgrade-time converge
add, remove or change IAM, secrets, service accounts or resources, and cut
that release as a release candidate first
(["A release that raises the infra contract"](#a-release-that-raises-the-infra-contract)). The
release checks diff the files in `INFRA_CONTRACT_PATHS` (the stacks,
`stack-contract.ts`, `stack-converge.ts`, `runtime-secrets.ts`,
`operator-access.ts`, `gcp-names.ts`, and the upgrade-time mutators
`upgrade/converge.ts`, `mcp-iap.ts`, `default-firewall.ts`, the
upgrader's and the converge job's setup; listed in
`release-contract.ts`; tests and READMEs excluded) against the previous stable tag: if any changed and the number did
not, the cut is refused. When the change is infra-neutral (a comment, a
refactor, a log line), re-cut with `ack_infra_neutral`
(`--ack-infra-neutral`) instead. The number never goes down.

**Rollback across a bump.** The automatic rollback inside `upgrade` keeps
working, because retired bindings and env are removed only after both
services run the new release. A rollback *after* the upgrade finished is
not: the older release's revisions may need IAM bindings, secrets or env
the newer one removed, and the in-cloud upgrader can neither change IAM
nor install an older release. Operators roll back by running the older
release's CLI (`bunx @caelo-cms/provisioning@<old> upgrade --version
<old>`), which re-applies that release's env contract and bindings. A
release that bumps the number says so in its release notes (PR body) and
names what the older release needs back; the GCP install page in the docs
at caelo-cms.com/docs/ ("Rolling back to an earlier release") carries the
procedure.

### Intermediate stops (stepping stones)

`directFromVersion` comes from `RELEASE_DIRECT_FROM_VERSION` in
`release-contract.ts`: the oldest installed release the new one applies
to directly. **Raise it** when a release depends on a migration or a
runtime change an older install has not been through (expand/contract
only guarantees N-1 → N). An older install then still updates with one
click: the release's own update job installs the newest earlier release
that applies to the install first (a stepping stone), then the release,
in one run, each with its own backup, migrations, health check and
rollback. Settings → Updates names the stone before the click ("installs
v0.12.28 first, then v0.12.33"). Details, and when a stone cannot be
installed that way: [`docs/dev/release-manifest.md`](docs/dev/release-manifest.md#stepping-stones-directfromversion-1993).

`minFromVersion` comes from `RELEASE_MIN_FROM_VERSION`: the oldest
installed release whose update job takes a request at all. **Never raise
it towards the direct floor.** Every job's stage 1 judges it, also the
stage 1 of releases from before stepping stones, which reads it as "apply
directly from here" and refuses below it before the new release's code
runs; the Owner then has no button for the step the refusal names
(v0.12.29 to v0.12.32 signed 0.12.25 here and stranded every install
below it). It stays at 0.10.0, the first release with in-product
updates; the manifest build (`scripts/release-manifest.ts`) refuses a
direct floor below it.

Before raising the direct floor, check that a stone exists for the
installs out there: a stable release at or above the new floor whose own
direct floor is at or below theirs, and whose infrastructure contract and
roll configuration are either theirs (budget changes aside) or the new
release's (otherwise the update stops and names the stone's own
installer). A release that raises the infrastructure contract right after
a contract-raising stone is the case to avoid. When the new release
changes shipped plugins the stone also ships, the update stops at the
stone so the Owner approves those changes there first (#1894); one more
Update installs the release.

### Roll configuration

`rollConfigVersion` comes from `ROLL_CONFIG_VERSION` in
`packages/shared/src/roll-config.ts`: what a roll applies to the services
besides their images (env contract, service accounts, secret files,
volumes, resources, the connection budget). The update jobs judge
stepping stones by it
([`docs/dev/release-manifest.md`](docs/dev/release-manifest.md#stepping-stones-directfromversion-1993)).

**The roll golden decides when it rises.**
`packages/provisioning/src/upgrade/__tests__/roll-config.golden.json`
records the exact arguments app-roll produces for fixed installs: never
budgeted on both Google Cloud providers and three database tiers, one
converged on the current release (labels, pool env and secret files in
place, the admin's memory and maximum instances raised outside Caelo, a
retired secret file still mounted), and one on the converge route (the
remote-MCP identity env and the database's DNS host the converge's hooks
hand the roll). It replays the gcloud answers each install was recorded
with, so only a change to the roll code changes it; its test in
`upgrade.test.ts` fails on any difference. So:

- **A change to what a roll applies** re-records the golden
  (`CAELO_UPDATE_ROLL_GOLDEN=1 bun test packages/provisioning/src/upgrade/upgrade.test.ts`),
  raises `ROLL_CONFIG_VERSION` and adds its step to `ROLL_CONFIG_STEPS`
  in the same PR. The golden records the number, so it cannot be
  re-recorded for an old one. CI's step "Roll configuration raised with
  its golden" (`scripts/roll-config-check.ts`) compares the golden with
  the main the change lands on (a PR: the merge commit's first parent; a
  push to main: the main it replaced, `github.event.before`, since a
  rebase merge pushes several commits) and fails when a recorded install
  changed without a raise above main's number: a raise an earlier PR of
  the cycle made covers nothing a later PR changes. No acknowledgement
  skips it. The release cut repeats the check against the previous tag.
- **The recorded answers are frozen.** A changed or dropped answer of a
  recorded install counts as a change like a changed argument: editing
  the live state can make a changed roll look the same (live made equal
  to the new desired state). A new answer (a call the roll did not make
  before) and a new install are coverage. New live state goes in a new
  install.
- **A refactor that leaves the golden as it was raises nothing**, even
  when it touches a file in `ROLL_CONFIG_PATHS` (`release-contract.ts`);
  the check then prints a reminder. When a change shows only on an install
  the golden does not record, add that install to the golden first, in a
  PR of its own, then make the change.
- **Pick the step's kind by what a stone gets across it.** A stone
  installed across a `budget` step gets the target's budget numbers. So
  `budget` is only for a change to WHICH budget settings a roll applies
  (the pool env, the services' maximum instances, the budget's labels). A
  change to how the numbers are computed (the per-connection memory
  model, reserves, the tiers' figures, anything else that feeds the
  numbers) is `config`: the numbers fit the code they were measured for.
  Everything else is `config` too.
- **Say when a step loosens the budget.** Every stone, however it is
  installed, gets the target's connection budget. A step after which a
  roll gives the services more connections on the same server (a pool or
  a maximum instance count in the golden went up: the per-connection cost
  fell, a reserve shrank) sets `loosensBudget: true`, and no stone is
  installed across it (`update-path.ts`): its own code was measured for
  the tighter numbers. The check refuses a golden whose budget numbers
  rose without such a step. None of the steps so far loosened it.

`ROLL_CONFIG_PATHS` lists the files that decide what a roll applies; a
test in `release-manifest.test.ts` fails when the code a roll's arguments
come from (`ROLL_WALK_ENTRIES`: app-roll.ts and the remote-MCP identity)
reaches a module (its runtime imports, transitively) that is neither
listed nor in `ROLL_IMPORTS_NOT_CONFIG` with the reason it decides nothing
a roll applies, and when an import cannot be followed. Releases before
the manifest field carry their number in `LEGACY_ROLL_CONFIG`, which ends
at `LEGACY_ROLL_CONFIG_UNTIL` (v0.12.32); a later release that signs no
number has none.

---

## Release list

An install's release check asks GitHub's API first. GitHub answers 60
unauthenticated requests an hour per address, and Cloud Run installs
share their outgoing addresses with other Google Cloud customers, so the
check is refused now and then (#2021). It then reads the **release
list**: `release-list:stable` in the public registry, next to the
manifests. The list holds the stable releases (at most 30, newest first)
with their publish dates and the newest one's notes
(`packages/shared/src/release-list.ts`).

`release.yml`'s last job writes it from GitHub's own releases list as it
is at that moment (`scripts/release-list.ts generate`), reads it back the
way an install does and, after a stable release, fails unless the list
names that release (`verify --expect-version`). It runs for a release
candidate too. A candidate changes nothing in the list; the run shows
that the job works before a release depends on it.

No job waits for it and installs ask GitHub first, so a failed run holds
back nothing: the release is out, and only installs GitHub refuses do not
see it yet. An install that already knows a newer release than the list
names does not take the list as an answer, so a stale list never hides a
release an install has seen. Run it again on its own:

```bash
gh workflow run release-list.yml   # or Actions → release-list → Run workflow
```

Run it by hand too after a GitHub Release was deleted, turned into a
pre-release or re-dated: the list is what GitHub listed when it was last
written, and nothing rewrites it between releases. Each run writes the
whole list, so the order of runs does not matter.

## Pre-releases

A release candidate (`vX.Y.Z-rc.N`) is how a release is tested on a
scratch install before any install is offered it (#1558). Cut it like any
release, with the explicit version: release-cut with `version`
`0.6.0-rc.1`, or locally

```bash
bun scripts/release.ts 0.6.0-rc.1
git push origin v0.6.0-rc.1
```

The release pipeline:
- Publishes npm with `--tag rc`, so `bunx @caelo-cms/provisioning` and the
  versionless installer keep the prior stable release; the candidate is
  `@caelo-cms/provisioning@0.6.0-rc.1`.
- Tags the images `:0.6.0-rc.1` plus the marker `:rc-0.6.0-rc.1`, never
  `:0.6` or `:latest` (`scripts/image-tags-to-move.sh` moves no tag for a
  pre-release). The release manifest gets the same two tags.
- Mirrors images and manifest to the GCP Artifact Registry, whose cleanup
  policy deletes them by the `rc-` marker once they are 14 days old (a
  candidate still among the 10 newest versions of its package stays until
  newer ones push it out;
  [`docs/maintainer-public-registry-setup.md`](docs/maintainer-public-registry-setup.md),
  "Retention"). GHCR keeps them.
- Marks the GitHub Release as pre-release. Settings → Updates reads
  `releases/latest`, which skips pre-releases, so no install is offered
  one; `release-latest`, the MCP Registry and the docs sync stay on the
  stable release.

A release candidate is for test installs only. On Google Cloud the
services keep running on Cloud Run's own copy of their image, but the
install's Cloud Run jobs (update, converge, quality audit, page capture)
pull their image each time they run, so once the candidate is deleted the
install can no longer update from Settings → Updates or audit a Stage.
`init --version` and `upgrade --version` (or `--channel rc`) therefore warn
and ask before they install one; `--accept-release-candidate` confirms in a
script.

The final release's changelog stanza (its GitHub Release notes) lists the
commits since its last candidate; the candidates' stanzas sit below it in
`CHANGELOG.md`.

### A release that raises the infra contract

Cut it as a release candidate first, and test both ways an install
reaches it before any install is offered it:

1. Cut `vX.Y.Z-rc.1` (above).
2. Scratch-install it in a new Google Cloud project, with the candidate's
   own installer (and the same with `--provider gcp-firebase` when the
   change touches that stack):

   ```bash
   bunx @caelo-cms/provisioning@X.Y.Z-rc.1 init --provider gcp --version X.Y.Z-rc.1 \
     --domain <scratch-domain> --owner-email <you> --region <region>
   ```

3. Test the update from the previous stable release: scratch-install it
   (`bunx @caelo-cms/provisioning@<previous> --provider gcp`), then

   ```bash
   bunx @caelo-cms/provisioning@X.Y.Z-rc.1 upgrade --version X.Y.Z-rc.1 --install <scratch-domain>
   ```

4. Fix what broke on main and cut `-rc.2`; repeat until both pass.
5. Cut the final `vX.Y.Z`. A scratch install on the candidate is offered
   it in Settings → Updates (a stable release is newer than its
   candidates), which tests the in-product update too.
6. Destroy the scratch installs (`cms-provision destroy`) before their
   candidate is deleted.

---

## Upgrading

If you're an **operator** running a Caelo install (not a maintainer
cutting a release), use the lifecycle CLI:

```bash
bunx @caelo-cms/provisioning status                # show current vs. latest
bunx @caelo-cms/provisioning upgrade               # → :latest stable
bunx @caelo-cms/provisioning upgrade --version 0.5.3
bunx @caelo-cms/provisioning upgrade --channel rc  # newest release candidate or stable, whichever is newer
```

A release candidate is for test installs only (see ["Pre-releases"](#pre-releases));
on Google Cloud the upgrade asks before it installs one.

The admin app's notification bell also shows a "vX.Y.Z available"
entry when running version is stale (24h-cached check against the
GitHub Releases API).

**Pulumi state location (#696).** New GCP installs keep Pulumi's state,
`install.json` and `progress.json` in `gs://<project>-caelo-ops` with a
Cloud KMS key (`caelo/pulumi-state`) as secrets provider. Installs from
before that keep them in `~/.caelo-<id>/` until the operator runs
`bunx @caelo-cms/provisioning state migrate --install <id>` (`upgrade`
prints the reminder). A release must not change the `stateBackend` shape
in `install.json` or the bucket layout (`pulumi/`, `install/`) without a
migration in `state migrate`. Maintainer dogfood order for the move:
caelo-cms.com → viu.one → searchviu (dry run first, each one verified with
`status` before the next).

---

## Lockstep enforcement

CI runs `bun scripts/release.ts --check` on every push. PRs that
hand-edit a single `package.json` `version` field fail the check —
all bumps must go through the release script.

If the check fails locally:
```bash
bun scripts/release.ts --check
# ✗ 1 package(s) drift from v0.2.0:
#   ./packages/admin-core/package.json: 0.2.1
```
Either revert the hand-edit, or run a real bump via the script.
