# SPDX-License-Identifier: MPL-2.0
#
# Caelo CMS — admin app.
#
# Multi-stage build. Builder stage installs the workspace, manually
# fetches the Rollup native binding (Bun's transitive optional-deps
# gap, oven-sh/bun#14918), and runs the SvelteKit build under Bun's
# own runtime so the `bun` virtual import resolves. Runtime stage
# carries only the production closure.
#
# CLAUDE.md §11.C: this image is published to ghcr.io/caelo-cms/admin
# by .github/workflows/release-images.yml. End-users never build it.

FROM denoland/deno:bin-2.9.10 AS deno

FROM node:26.15.1-bookworm-slim AS node

# #1650 — the core catalog's embedding models (packages/shared/src/
# embedding-models.ts), fetched from their pinned revisions and verified by
# SHA-256 (packages/models/scripts/fetch-models.ts): a file that is not the
# reviewed one never lands. A stage of its own over the catalog and the fetch
# code only, so it re-runs when the catalog changes; `--epoch` stamps one
# fixed time, so the same models are the same layer digest in every build
# (#1559). The script needs nothing installed but the catalog file, which
# the symlink resolves as `@caelo-cms/shared/embedding-models`. Each model
# gets its NOTICE.txt (source, revision, licence text from licenses/). #1782:
# the stage then derives the files a process loads (the graph without its
# token table, the table, the compact tokenizer), checks them against the
# catalog's pins, and `--runtime-only` drops the publisher's files.
FROM oven/bun:1.5.0 AS models
WORKDIR /repo
COPY packages/shared/package.json packages/shared/
COPY packages/shared/src/embedding-models.ts packages/shared/src/
COPY packages/models/src/fetch.ts packages/models/src/files.ts packages/models/src/derive.ts packages/models/src/bpe.ts packages/models/src/token-table.ts packages/models/src/
COPY packages/models/scripts/fetch-models.ts packages/models/scripts/
COPY licenses/Apache-2.0.txt licenses/MIT.txt licenses/
RUN mkdir -p node_modules/@caelo-cms && \
    ln -s ../../packages/shared node_modules/@caelo-cms/shared && \
    bun packages/models/scripts/fetch-models.ts --dir /models --licenses licenses --runtime-only --epoch

FROM oven/bun:1.5.0 AS builder

# Node + npm come from the official image, not Debian's apt package
# (Node 18 on bookworm). Two consumers:
# - npm works around Bun's transitive optionalDependencies gap
#   (oven-sh/bun#14918): Bun fails to install Rollup's per-platform native
#   binding even when listed; npm handles it correctly. We use npm only to
#   fix up the rollup install — Bun stays the workspace package manager.
# - `bun x vite build` below runs Vite under this Node, and SvelteKit 3
#   requires Node >= 22.17 (Promise.withResolvers et al.).
# Only the node binary is copied, not its shared-library closure. Since
# Node 26 the official binary links against libatomic.so.1, which the
# node image carries but oven/bun does not, so install it here (apt picks
# the right architecture for each platform of the multi-arch build).
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN apt-get update && \
    apt-get install -y --no-install-recommends libatomic1 && \
    rm -rf /var/lib/apt/lists/* && \
    ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && \
    ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx && \
    node --version && npm --version

WORKDIR /repo

# Copy lockfile + bunfig + every workspace package.json first so `bun
# install` is layer-cached against actual dependency changes, not source
# edits. `bunfig.toml` pins `linker = "hoisted"` — without it Bun falls
# back to the default `isolated` linker inside the container, transitive
# deps like `oxc-parser` land only under `node_modules/.bun/<pkg>@<ver>/`
# instead of `node_modules/<pkg>/`, and `apps/admin/vite.config.ts`'s
# `createRequire(import.meta.url).resolve("oxc-parser/src-js/index.js")`
# at config-load time throws `MODULE_NOT_FOUND`. Local dev hides this
# because the file is read on the host where it lives.
COPY package.json bun.lock bunfig.toml tsconfig.base.json tsconfig.json ./
COPY apps/admin/package.json apps/admin/
COPY apps/api-gateway/package.json apps/api-gateway/
COPY apps/static-generator/package.json apps/static-generator/
COPY packages/shared/package.json packages/shared/
COPY packages/query-api/package.json packages/query-api/
COPY packages/admin-core/package.json packages/admin-core/
COPY packages/font-service/package.json packages/font-service/
COPY packages/plugin-sdk/package.json packages/plugin-sdk/
COPY packages/plugin-component-kit/package.json packages/plugin-component-kit/
COPY packages/plugin-sandbox/package.json packages/plugin-sandbox/
COPY packages/plugin-host/package.json packages/plugin-host/
COPY packages/collection-index/package.json packages/collection-index/
COPY packages/models/package.json packages/models/
COPY packages/site-importer/package.json packages/site-importer/
COPY packages/migrations/package.json packages/migrations/
COPY packages/mcp-server/package.json packages/mcp-server/
COPY packages/provisioning/package.json packages/provisioning/
COPY packages/plugins/forms/package.json packages/plugins/forms/
COPY packages/plugins/comments/package.json packages/plugins/comments/
COPY packages/plugins/newsletter/package.json packages/plugins/newsletter/
COPY packages/plugins/ratings/package.json packages/plugins/ratings/
COPY packages/plugins/auth/package.json packages/plugins/auth/
COPY packages/plugins/international-site/package.json packages/plugins/international-site/
COPY packages/plugins/consent-manager/package.json packages/plugins/consent-manager/
COPY packages/plugins/site-search/package.json packages/plugins/site-search/
COPY packages/plugins/site-assistant/package.json packages/plugins/site-assistant/
COPY packages/plugins/seo/package.json packages/plugins/seo/

RUN bun install

# Patch up missing native bindings via npm. Bun has a documented gap
# installing transitive optionalDependencies (oven-sh/bun#14918), which
# affects every package that ships per-platform native binaries:
#   @rollup/rollup-linux-x64-gnu       — required by Vite/Rollup at build time.
#   @oxc-parser/binding-linux-x64-gnu  — required at RUNTIME by the inlined
#                                        oxc-parser dispatcher (see
#                                        apps/admin/vite.config.ts
#                                        forceOxcParserNativeEntry and #53).
#                                        Do NOT narrow this block away from
#                                        oxc-parser — dropping the binding
#                                        re-breaks the admin Docker image.
#   @tailwindcss/oxide-linux-x64-gnu   — required by Tailwind 4 at build time.
#   @rolldown/binding-linux-x64-gnu    — required by Rolldown at build time.
#   lightningcss-linux-x64-gnu         — required by Tailwind/Vite at build time.
# Discover them all from bun.lock, install in an isolated /tmp dir (so npm
# doesn't see workspace:* protocol), then copy each into
# apps/admin/node_modules/.
# Bun's transitive optionalDependencies gap (oven-sh/bun#14918) skips
# the per-platform native bindings. Scan bun.lock for every package
# whose resolved spec contains "linux-x64" (matches both -linux-x64-gnu
# Rollup-style and bare -linux-x64 sharp-style) and install all of them
# via npm in /tmp (so npm doesn't see the workspace:* protocol). Then
# copy each into apps/admin/node_modules. xargs avoids the shell variable
# expansion fragility that bit a previous iteration.
# musl variants are skipped: builder and runtime are Debian (glibc), and
# npm >= 10 rejects a libc mismatch with EBADPLATFORM instead of
# installing an unusable binding.
RUN set -e && \
    mkdir -p /tmp/native-bin && cd /tmp/native-bin && \
    grep -oE '"[a-zA-Z0-9@/_.-]+-linux-x64(-gnu|-musl)?@[^"]+' /repo/bun.lock \
      | sed 's/^"//' | grep -v -- '-musl@' | sort -u > /tmp/native-list && \
    test -s /tmp/native-list || (echo "no linux-x64 native deps found" && exit 1) && \
    echo "Installing native bindings:" && cat /tmp/native-list && \
    xargs -a /tmp/native-list npm install --no-save --no-package-lock && \
    cd /tmp/native-bin/node_modules && \
    for ENTRY in $(find . -maxdepth 2 \( -name "*-linux-x64" -o -name "*-linux-x64-gnu" -o -name "*-linux-x64-musl" \) -type d); do \
      DEST="/repo/apps/admin/node_modules/${ENTRY#./}"; \
      mkdir -p "$(dirname "${DEST}")"; \
      rm -rf "${DEST}"; \
      cp -r "${ENTRY}" "${DEST}"; \
      echo "Copied ${ENTRY} → ${DEST}"; \
    done

# Build-time `bun` shim. Caelo source no longer value-imports "bun"
# (uses globalThis.Bun directly), but vendor code does — drizzle-orm's
# bun-sql/driver.js does `import { SQL } from "bun"` and we can't edit
# it. SvelteKit's vite/rollup bundles drizzle and tries to resolve
# "bun" at build time. Provide a shim that re-exports the runtime
# globalThis.Bun built-ins:
#   - At BUILD time: SvelteKit's adapter Worker loads the SSR chunks
#     under Node, finds the shim package, exports are undefined →
#     accessed lazily by drizzle, no errors at module-load time.
#   - At RUNTIME under Bun: globalThis.Bun is the real built-in, so
#     drizzle's `new SQL(url)` calls Bun's real constructor.
# Written before the source is copied: it is part of the dependency tree
# staged below (#1559), and .dockerignore keeps every node_modules out of
# the build context, so `COPY . .` never touches it.
RUN mkdir -p /repo/node_modules/bun && \
    printf '{"name":"bun","version":"0.0.0-shim","type":"module","main":"index.js"}\n' \
      > /repo/node_modules/bun/package.json && \
    printf 'const G = globalThis;\nexport const SQL = G.Bun?.SQL;\nexport const Glob = G.Bun?.Glob;\nexport default G.Bun ?? {};\n' \
      > /repo/node_modules/bun/index.js

# #1559 — the dependency trees the runtime stage copies, staged as
# reproducible layers. A fresh install gives every file a new timestamp, so
# the image's two node_modules layers (about 310 MB compressed) got new
# digests on every release, although their content is the same unless
# bun.lock changes. Here, before the source arrives (so this step re-runs
# only when the manifests or bun.lock change), each tree is copied under a
# staging root that holds its whole path from `/`, and every entry gets one
# fixed timestamp, the parent directories included. The runtime stage copies
# each staging root with `COPY --link`, so the layer is exactly this tree:
# the same bytes, and the same digest, in every build of the same
# dependencies. Any fixed time works; 2000-01-01 stays clear of the 1980
# floor of ZIP-style timestamps. Nothing later in the build writes into
# these trees except SvelteKit's generated `$app` types (copied on their
# own in the runtime stage) and Vite's empty `.vite-temp` directory.
# #1650 — ONNX Runtime ships every platform's native library in one npm
# package (about 290 MB) and every WebAssembly build in another (about
# 145 MB). The admin runs the linux x64 library (the index job's
# embeddings) and, for a query it embeds like the gateway, the SIMD build;
# the rest is dropped before the tree is staged. `test` fails the build if
# a release moves the files this keeps.
RUN set -e && \
    ort=/repo/node_modules/onnxruntime-node/bin/napi-v6 && \
    test -f "$ort/linux/x64/onnxruntime_binding.node" && \
    find "$ort" -mindepth 1 -maxdepth 1 ! -name linux -exec rm -rf {} + && \
    find "$ort/linux" -mindepth 1 -maxdepth 1 ! -name x64 -exec rm -rf {} + && \
    web=/repo/node_modules/onnxruntime-web/dist && \
    test -f "$web/ort-wasm-simd-threaded.wasm" && test -f "$web/ort.node.min.mjs" && \
    find "$web" -type f ! -name ort-wasm-simd-threaded.wasm ! -name ort-wasm-simd-threaded.mjs \
      ! -name ort.node.min.mjs ! -name ort.node.min.js -delete

RUN mkdir -p /deps/root/app /deps/admin/app/apps/admin && \
    cp -a /repo/node_modules /deps/root/app/node_modules && \
    cp -a /repo/apps/admin/node_modules /deps/admin/app/apps/admin/node_modules && \
    find /deps -exec touch -h -d @946684800 {} +

# Now the source.
COPY . .

# Build @caelo-cms/shared first. Vite (running under Node) resolves
# `@caelo-cms/shared` via the symlinked workspace's package.json
# `main` → `./dist/index.js`. Without this step the dist doesn't
# exist and the build crashes with `ERR_MODULE_NOT_FOUND`. The
# shared package's `main` points at dist for npm consumers; the
# monorepo build path needs the same artifact ahead of time.
RUN bun run --filter @caelo-cms/shared build

# Issue #806 — the remote MCP endpoints run the same MCP servers as the
# stdio shim (`@caelo-cms/mcp-server/surfaces`); like shared, Vite under
# Node resolves the package's `import` condition → dist, so build it too.
RUN bun run --filter @caelo-cms/mcp-server build

# v0.2.18 — build every Tier-1 plugin's dist/. The plugin-host loader
# dynamic-imports `packages/plugins/<slug>/dist/index.js` at startup;
# without these built into the image, every plugin fails to load
# (recorded in plugin_errors). .dockerignore excludes dist/ from the COPY, so the
# Dockerfile must produce them itself. tsc -b is incremental, so the
# cost is negligible after the first cached layer.
RUN bunx tsc -b packages/plugins/*

# #387 one-trust-path — sign the plugin manifests this image ships with a
# throwaway build key and bake the matching public key as
# packages/plugins/.tier1-trust-root. The runtime loader verifies every
# manifest against it (NODE_ENV=production skips the boot-time re-sign),
# so the image never loads an unverified plugin. Provenance of the image
# as a whole is attested by cosign at the registry layer; the in-image
# signature proves the manifests match the dists they were built from.
# The private half never reaches the runtime stage (deleted here, and the
# runtime stage copies /repo/packages, not /repo).
RUN bun run apps/admin/scripts/sign-tier1-manifest.ts --new-key && rm -f .caelo-dev-key

# Build with `bun x vite build` (Node-style invocation, no Bun JIT).
# Bun's JIT under Docker amd64 here SIGILLs the same way it does on
# GitHub Actions runners — same Bun binary, same CPU baseline. Going
# through `bun x` runs vite as a normal subprocess that interprets its
# JS via Node-compatible execution.
RUN cd apps/admin && bun x vite build

# ---------------------------------------------------------------------------
# Runtime stage
# ---------------------------------------------------------------------------
# Pinned by digest (Dependabot's docker entry bumps it), so the packages the
# upgrade below starts from are the same on every build.
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS runtime

COPY --from=deno /deno /usr/local/bin/deno

# Every Debian package of this stage comes from one snapshot.debian.org
# timestamp: the base's packages are upgraded to it, and Playwright's
# Chromium dependencies below install from it. The base image is built from
# an older snapshot, so without the upgrade the image kept the libssl3t64,
# libzstd1 and zlib1g that Debian has since fixed, and the Trivy gate in
# release-images.yml blocks those. A rebuild installs the same versions; to
# take newer Debian fixes, move DEBIAN_SNAPSHOT (the same value as
# packages/provisioning/Dockerfile.ops, scripts/admin-ops-images.test.ts).
# The snapshot's Release files expire, hence Check-Valid-Until: no; the
# archive signature is still checked.
ARG DEBIAN_SNAPSHOT=20261216T024046Z
RUN printf '%s\n' \
      'Types: deb' \
      "URIs: http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}" \
      'Suites: trixie trixie-updates' \
      'Components: main' \
      'Signed-By: /usr/share/keyrings/debian-archive-keyring.pgp' \
      'Check-Valid-Until: no' \
      '' \
      'Types: deb' \
      "URIs: http://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT}" \
      'Suites: trixie-security' \
      'Components: main' \
      'Signed-By: /usr/share/keyrings/debian-archive-keyring.pgp' \
      'Check-Valid-Until: no' \
      > /etc/apt/sources.list.d/debian.sources && \
    echo 'Acquire::Retries "5";' > /etc/apt/apt.conf.d/80-retries && \
    apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get upgrade -y && \
    rm -rf /var/lib/apt/lists/*

# #428 — Chromium for server-side screenshots (chat + MCP screenshot_page,
# screenshot_external_page, migration ground truth). Without it every
# capture path failed on real installs; there is nothing to install later
# on Cloud Run. Installed from the repo-pinned Playwright so the browser
# build matches the library exactly. Only the playwright package is
# copied first, so this large layer is rebuilt on a Playwright bump, not on
# every dependency change.
# `--no-shell`: the full Chromium build only (launched with
# channel "chromium"), not the stripped headless shell — the full build
# also serves a later Lighthouse-style staging audit (#553).
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
# The pinned playwright carries its matching playwright-core nested (the root
# playwright-core is a different version pulled in by @playwright/mcp).
COPY --from=builder /repo/node_modules/playwright /tmp/pw/node_modules/playwright
RUN bun /tmp/pw/node_modules/playwright/cli.js install --with-deps --no-shell chromium && \
    rm -rf /tmp/pw /var/lib/apt/lists/*

# #1338 — the CA bundles every database URL names as sslrootcert
# (verify-full; packages/shared database-tls.ts DATABASE_CA_DIR). A fixed
# path outside /app, so a URL built anywhere names a file in every image.
COPY packages/shared/certs/ /etc/caelo/db-ca/

# #1650 — the embedding models the index job (and the in-process job of a
# self-hosted admin) embeds with: the `models` stage, verified at build.
COPY --link --from=models /models /opt/caelo/models
ENV CAELO_MODELS_DIR=/opt/caelo/models

# Reproduce the workspace layout under /app so node_modules resolution
# works the same way it did at build time (Bun nests admin-specific
# deps in apps/admin/node_modules; the SSR bundle's runtime requires
# walk up from /app/apps/admin/build/server/chunks/...).
WORKDIR /app

# Workspace metadata (root + every package) so Bun knows about the
# workspace topology when the runtime resolves nested symlinks.
COPY --from=builder /repo/package.json ./package.json
COPY --from=builder /repo/bun.lock ./bun.lock

# Repo-root node_modules (hoisted shared packages): the staged tree, which
# brings /app/node_modules with it (#1559, see the builder). `--link` makes
# the layer exactly that tree, independent of the layers before it, so a
# release whose dependencies did not change reuses its digest. Copying
# /repo/node_modules here instead would put a dated /app entry in the layer.
COPY --link --from=builder /deps/root/ /

# Workspace source the runtime needs (the bundled SSR output references
# packages/* + plugin manifests at runtime).
COPY --from=builder /repo/packages ./packages

# The pre-built SvelteKit admin output + its package.json + nested
# node_modules (admin-specific deps like clsx, bits-ui, etc.; staged and
# linked like the root tree, #1559).
COPY --from=builder /repo/apps/admin/package.json ./apps/admin/package.json
COPY --from=builder /repo/apps/admin/build ./apps/admin/build
COPY --link --from=builder /deps/admin/ /
# SvelteKit writes the admin's generated route types into node_modules/$app
# during the build. They follow the routes, not the dependencies, so they
# get a small layer of their own (`\$` keeps `$app` from being read as a
# build variable).
COPY --from=builder /repo/apps/admin/node_modules/\$app ./apps/admin/node_modules/\$app

# v0.2.78 — bundle the static-generator source so deploy.trigger's
# subprocess (`bun run apps/static-generator/src/cli.ts`) finds it
# at the path the admin process passes via CAELO_GENERATOR_CLI.
# Pre-v0.2.78 the runtime image only had `apps/admin/`, so the
# subprocess errored with `Module not found
# "/app/apps/apps/static-generator/src/cli.ts"`. CAELO_GENERATOR_CLI
# is set by the GCP Pulumi stack on the admin Cloud Run service to
# the absolute path here.
COPY --from=builder /repo/apps/static-generator ./apps/static-generator

# #794 — sharp loads the prebuilt libvips from @img/sharp-libvips-<platform>,
# which this image redistributes. libvips and several bundled libraries are
# LGPL-3.0-or-later and the npm package carries no licence file, so generate
# the LGPL-3.0 §4 notice (versions, source link, LGPL + GPL texts) from what
# is installed in the final tree. The generator fails if it finds no libvips
# package; the licence texts come from the repo, not the network.
COPY scripts/libvips-notice.ts /tmp/notice/libvips-notice.ts
COPY licenses /tmp/notice/licenses
RUN bun /tmp/notice/libvips-notice.ts --root /app --licenses /tmp/notice/licenses \
      --out /app/THIRD_PARTY_NOTICES.txt && \
    rm -rf /tmp/notice

ENV NODE_ENV=production
ENV PORT=3000
# Multipart font imports (8 MiB font + license) and chat images (5 MiB)
# plus form overhead exceed the adapter's 512 KiB default.
ENV BODY_SIZE_LIMIT=12M
EXPOSE 3000

WORKDIR /app/apps/admin
CMD ["bun", "--bun", "build/index.js"]
