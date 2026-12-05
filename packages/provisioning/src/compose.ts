// SPDX-License-Identifier: MPL-2.0

/**
 * P14 — production docker-compose.yml generator.
 *
 * Emits the production stack: Postgres + Caddy + the Caelo services
 * (admin, gateway and — #1328 — the MCP-Auth-Proxy). Idempotent: same
 * input → byte-identical output. The CLI's `init` / `up` / `upgrade` sub-commands
 * write this to `.caelo/docker-compose.yml`.
 *
 * #696 — the admin and gateway run the PREBUILT, cosign-verified release
 * images, pinned by digest (CLAUDE.md §11.C: "a PR that requires the user to
 * run docker build is a regression"). Nothing of a Caelo source checkout is
 * mounted. The digest pin is what `upgrade` moves; a tag would let a
 * `docker compose pull` change the running release behind the operator's
 * back. Contributors who want their working tree in the containers ask for
 * {@link DevImages} explicitly (`init --dev`) — never the default.
 *
 * #707 — no `container_name`: Compose names containers per project, so an
 * install can share a host with other stacks (a fixed `caelo-postgres`
 * collides with the contributor dev stack's container of that name). Every
 * CLI command addresses containers by service name (`docker compose exec`).
 * Backups are `pg_dump`s plus the media and site files (self-hosted-backup.ts);
 * there is no pgBackRest sidecar — it never had access to the data volume.
 * No MinIO either: nothing in Caelo used it (media live in `.caelo/media/`),
 * and its `minio/minio` image is no longer published, so the service made
 * every fresh `docker compose up` fail.
 */

import { CADDY_REDIRECTS_FILE, SELF_HOSTED_CA_FILE, verifyFullQuery } from "@caelo-cms/shared";
import { caddyRedirectReloadCommand } from "./caddy-redirects.js";
import { COLLECTIONS_LIVE_STORE_ENV, COLLECTIONS_STAGING_STORE_ENV } from "./collection-stores.js";
import { DEFAULT_MAX_CONNECTIONS, stackPoolBudget } from "./pool-budget-stack.js";
import {
  SELF_HOSTED_DB_HOST,
  SELF_HOSTED_TLS_DIR,
  SELF_HOSTED_TLS_FILES,
} from "./self-hosted-db-tls.js";
import {
  ADMIN_MEMORY_DEFAULT,
  GATEWAY_ENVIRONMENT_ENV,
  GATEWAY_MAIL_KEY_FILE_ENV,
  GATEWAY_MAIL_STAGING_KEY_FILE_ENV,
  GATEWAY_TRUSTED_PROXY_HOPS,
  MCP_AUTH_PROXY_TRUSTED_PROXY_HOPS,
  memoryQuantityMiB,
  parseSchedulerIntervalMinutes,
  publicSiteUrl,
  REMOTE_MCP_MODE,
  REMOTE_MCP_MODE_ENV,
  STAGING_GATEWAY_TRUSTED_PROXY_HOPS,
  STAGING_STORAGE_ENV,
  TRUSTED_PROXY_HOPS_ENV,
} from "./stack-contract.js";
import { ghcrRepository, isImageDigest, type ReleaseService } from "./upgrade/release-images.js";

/** The release images, each `ghcr.io/caelo-cms/<svc>@sha256:…`. */
export interface ReleaseImages {
  readonly mode: "release";
  readonly admin: string;
  readonly gateway: string;
  /**
   * #1328 — the MCP-Auth-Proxy. Absent only for a release recorded before
   * the proxy shipped (a rollback target in release.json): its Compose file
   * then has no proxy service, exactly as that release ran.
   */
  readonly "mcp-auth-proxy"?: string;
}

/**
 * Contributor-only: run the admin + gateway from the Caelo checkout the
 * `.caelo/` dir lives in (bind mount on `oven/bun`). Never for an end-user
 * install — it needs the repo and builds nothing reproducible.
 */
export interface DevImages {
  readonly mode: "dev";
}

export type ComposeImages = ReleaseImages | DevImages;

/** The admin's HTTP port inside the Compose network (the Caddyfile proxies to it). */
export const COMPOSE_ADMIN_PORT = 5173;

/**
 * #1254 — the Compose install's connection budget: one admin and one
 * gateway container on a Postgres started with exactly
 * `DEFAULT_MAX_CONNECTIONS["self-hosted"]` slots (the postgres service's
 * `command`), so the pool sizes below always match the server.
 *
 * #1772 — connections only (`database: null`): Postgres is one container on
 * a machine the operator sizes, so there is no tier whose memory the
 * budget could count. docs/dev/connection-budget.md says what each
 * connection holds, for sizing that machine.
 */
export const COMPOSE_POOL_BUDGET = stackPoolBudget("self-hosted", {
  maxConnections: DEFAULT_MAX_CONNECTIONS["self-hosted"],
  database: null,
  adminMaxInstances: 1,
  gatewayMaxInstances: 1,
  // #1329 — one staging gateway container (P3b-2) next to the live one.
  stagingGatewayMaxInstances: 1,
});

/** The budget's env as Compose `environment:` lines for `service`. */
function poolEnvLines(service: "admin" | "gateway"): string {
  return COMPOSE_POOL_BUDGET.env[service].map((e) => `      ${e.name}: "${e.value}"`).join("\n");
}
/** `.caelo/<this>/` holds the pending Owner-bootstrap token the admin consumes. */
export const BOOTSTRAP_DIR = "bootstrap";

/**
 * Where the host's `.caelo/output/` appears in the admin (read-write, the
 * generator's output root) and in Caddy (read-only). The seeded deploy
 * targets' `out_dir` (`output/<env>`) resolves below it, which is where the
 * Caddyfile's site roots point (`/srv/caelo/output/<env>/current`).
 */
export const SITE_OUTPUT_ROOT = "/srv/caelo";

/**
 * #587 — every site's redirect snippet as Caddy sees it (one per deploy
 * target below {@link SITE_OUTPUT_ROOT}); the Caddy container reloads when
 * any of them changes (caddy-redirects.ts).
 */
export const COMPOSE_REDIRECT_SNIPPETS = `${SITE_OUTPUT_ROOT}/output/*/current/${CADDY_REDIRECTS_FILE}`;

/** `.caelo/<this>/` holds the uploaded media (the admin's local media adapter root). */
export const MEDIA_DIR = "media";
/** Where {@link MEDIA_DIR} appears in the admin container (its `MEDIA_ROOT_DIR`). */
export const MEDIA_ROOT = "/data/media";

/**
 * Epic #1644 — `.caelo/<this>/` holds the plugin collection stores:
 * `staging/` (change files and the releases each Stage builds; the index
 * job runs inside the admin here) and `live/` (what Publish live copied).
 * On the host, so a recreated container keeps them, like the media.
 */
export const COLLECTIONS_DIR = "collections";
/** Where {@link COLLECTIONS_DIR} appears in the admin container (read-write). */
export const COLLECTIONS_ROOT = "/data/collections";
/**
 * Where a gateway sees its own environment's store, read-only: the live
 * gateway `live/`, the staging gateway `staging/`, never the other one.
 */
export const GATEWAY_COLLECTIONS_ROOT = "/srv/collections";

/**
 * #1654 — the visitor AI's key per environment: `live/key.json` and
 * `staging/key.json` on the host. The admin replaces a file when the Owner
 * stores or removes a key and reads none (no admin code path opens it); each
 * gateway mounts its own environment's directory read-only, never the other.
 * A directory, not the file: the admin replaces the file atomically (a new
 * inode), which a single-file bind mount would never see.
 */
export const VISITOR_AI_DIR = "visitor-ai";
/** Where {@link VISITOR_AI_DIR} appears in the admin container (read-write). */
export const VISITOR_AI_ROOT = "/data/visitor-ai";
/** Where a gateway sees its own environment's key directory. */
export const GATEWAY_VISITOR_AI_DIR = "/secrets/visitor-ai";

/**
 * #1896 — the gateways' mail key per environment, kept exactly like the
 * visitor-AI key ({@link VISITOR_AI_DIR}): `live/key.json` and
 * `staging/key.json` on the host, created as `{}`; the admin replaces a
 * file when the Owner stores or removes a key and reads none; each gateway
 * mounts its own environment's directory read-only, never the other.
 */
export const GATEWAY_MAIL_DIR = "gateway-mail";
/** Where {@link GATEWAY_MAIL_DIR} appears in the admin container (read-write). */
export const GATEWAY_MAIL_ROOT = "/data/gateway-mail";
/** Where a gateway sees its own environment's mail key directory. */
export const GATEWAY_MAIL_MOUNT_DIR = "/secrets/gateway-mail";

/** The gateway's HTTP port inside the Compose network. */
export const COMPOSE_GATEWAY_PORT = 8090;

/** #1330 — the staging gateway's HTTP port inside the Compose network. */
export const COMPOSE_STAGING_GATEWAY_PORT = 8091;

/** #1330 — the Compose service name of the staging gateway. */
export const COMPOSE_STAGING_GATEWAY_SERVICE = "caelo-staging-gateway";

/**
 * #1330 — where the staging gateway sees the staged builds: the admin's
 * `output/staging` (host `.caelo/output/output/staging`), mounted read-only.
 */
export const STAGING_GATEWAY_STORAGE_DIR = "/srv/staging";

/** #1328 — the MCP-Auth-Proxy's HTTP port inside the Compose network. */
export const COMPOSE_MCP_AUTH_PROXY_PORT = 8095;

/** #1328 — the Compose service name of the MCP-Auth-Proxy. */
export const COMPOSE_MCP_AUTH_PROXY_SERVICE = "caelo-mcp-auth-proxy";

/**
 * The Compose services that touch the databases — what `backup` and
 * `restore` stop while they read or rewrite them. Workers run inside the
 * admin (CLAUDE.md §11.B Tier 5); there is no orchestrator or runner
 * service. The staging gateway (#1330) holds the staging database's login.
 * The MCP-Auth-Proxy (#1328) is deliberately not here: it holds no
 * database login, so it keeps running, and a release from before it has no
 * such service for `up` to start. Its health is checked wherever the
 * install starts (self-hosted-start.ts) or rolls (self-hosted-upgrade.ts).
 */
export const COMPOSE_APP_SERVICES = [
  "caelo-admin",
  "caelo-gateway",
  COMPOSE_STAGING_GATEWAY_SERVICE,
] as const;

/**
 * Where Caddy reaches the admin and the gateway: their Compose service
 * names. Caddy runs in its own container, so `localhost` there is Caddy
 * itself (issue #707).
 */
export const COMPOSE_ADMIN_UPSTREAM = `caelo-admin:${COMPOSE_ADMIN_PORT}`;
export const COMPOSE_GATEWAY_UPSTREAM = `caelo-gateway:${COMPOSE_GATEWAY_PORT}`;
export const COMPOSE_STAGING_GATEWAY_UPSTREAM = `${COMPOSE_STAGING_GATEWAY_SERVICE}:${COMPOSE_STAGING_GATEWAY_PORT}`;
export const COMPOSE_MCP_AUTH_PROXY_UPSTREAM = `${COMPOSE_MCP_AUTH_PROXY_SERVICE}:${COMPOSE_MCP_AUTH_PROXY_PORT}`;

/**
 * The Caddy image, pinned to the release the generated Caddyfile is
 * validated against (caddy-validate.test.ts runs `caddy validate` on this
 * exact image in CI). A floating `caddy:2-alpine` could pick up a Caddy
 * that rejects the config on the next `docker compose pull`.
 */
export const CADDY_IMAGE = "caddy:2.11.7-alpine";

/** The host ports Caddy publishes for HTTP and HTTPS. */
export interface PublishedPorts {
  readonly http: number;
  readonly https: number;
}

/**
 * The Compose project an install's containers, network and volumes belong
 * to, emitted as the file's top-level `name`. Without it Compose names the
 * project after the directory holding the file — `.caelo` → `caelo` for
 * every install, so two installs on one host would share containers and
 * the database volume. New installs get one per domain; installs from
 * before this was stored keep `caelo`, the name their volumes carry.
 */
export function composeProjectName(domain: string): string {
  return `caelo-${domain
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")}`;
}

/** Whether `name` is a Compose project name (lowercase, digits, `-`, `_`; leading letter or digit). */
export function isComposeProjectName(name: string): boolean {
  return /^[a-z0-9][a-z0-9_-]*$/.test(name);
}

/** `https://<domain>`, with the published HTTPS port when it is not 443. */
export function selfHostedSiteUrl(domain: string, httpsPort: number): string {
  return httpsPort === 443 ? publicSiteUrl(domain) : `${publicSiteUrl(domain)}:${httpsPort}`;
}

/** Whether `port` can be published on the host (any TCP port). */
export function isPublishablePort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * `ghcr.io/caelo-cms/<service>@<digest>` — the only image reference shape a
 * release-mode Compose file accepts.
 */
export function ghcrImageRef(service: ReleaseService, digest: string): string {
  if (!isImageDigest(digest)) throw new Error(`not an image digest: ${JSON.stringify(digest)}`);
  return `${ghcrRepository(service)}@${digest}`;
}

/**
 * The digest of a release image reference, or null when `ref` is not a
 * digest-pinned reference to that service's Caelo repository.
 */
export function ghcrImageDigest(service: ReleaseService, ref: string): string | null {
  const prefix = `${ghcrRepository(service)}@`;
  if (!ref.startsWith(prefix)) return null;
  const digest = ref.slice(prefix.length);
  return isImageDigest(digest) ? digest : null;
}

/**
 * The application roles' passwords (bootstrap.sh creates the roles with
 * them). One per role, so the gateway — which gets only the public login —
 * never holds admin_role's (#613, #635, CLAUDE.md §2). An install's
 * config.json from before #635 still carries a `gateway` entry; it is
 * ignored.
 */
export interface RolePasswords {
  readonly admin: string;
  readonly public: string;
  /** #1329 — public_staging_role's, the staging gateway's login on cms_public_staging. */
  readonly publicStaging: string;
}

export interface ComposeSpec {
  readonly domain: string;
  /** #650 — the staging site's host; seeds the admin's staging host setting. */
  readonly stagingHost: string;
  /**
   * #650 / #1330 — the staging gate's key (`.caelo/config.json`
   * `stagingGateSecret`, generated once): signs "Open staging" links and
   * derives the crawler credentials. Admin only; the admin publishes it to
   * the staging gateway through the staging projection.
   */
  readonly stagingGateSecret: string;
  /** The Postgres superuser's; only the database container uses it. */
  readonly postgresPassword: string; // generated by cms-provision; persisted in .caelo/secrets
  readonly rolePasswords: RolePasswords;
  /**
   * P18 — project KEK (32 bytes hex) for at-rest encryption of AI provider
   * keys + future secrets. Generated per install by cms-provision; persisted
   * in `.caelo/secrets`. NEVER prompt the operator for this — auto-generated
   * via the same randomHex(32) the GCP stack uses.
   */
  readonly caeloSecretKek: string;
  /**
   * #770 — the shared HMAC secret of the admin's `/api/internal/*`
   * endpoints (`.caelo/internal-secret.json`), so host-side commands such as
   * `owner-reset` can reach them through `docker compose exec`. Admin only;
   * the gateway never gets it.
   */
  readonly internalSecret: string;
  /**
   * #1338 — SHA-256 (hex) of the database server certificate the Postgres
   * service mounts (`.caelo/postgres-tls/server.crt`). It is part of the
   * service's environment so a renewed certificate changes the service's
   * definition and `docker compose up -d` recreates Postgres: a bind-mounted
   * file whose content changes does not, and Postgres would keep serving
   * the old certificate until verify-full clients refuse it.
   */
  readonly dbTlsServerCertSha256: string;
  readonly anthropicApiKey?: string;
  readonly resendApiKey?: string;
  readonly diskSize: string;
  /**
   * #553 — memory reserved for the admin (it runs the Lighthouse quality
   * audit). Same `adminMemory` knob + default as every adapter
   * (stack-contract.ts); compose reserves it rather than capping it, so a
   * busy host never OOM-kills the admin at the limit.
   */
  readonly adminMemory?: string;
  /** Which Caelo images run (see {@link ComposeImages}). */
  readonly images: ComposeImages;
  /**
   * #1140 — the `schedulerIntervalMinutes` knob: how often the scheduler
   * container calls the admin's tick (1–15, default 5; stack-contract.ts
   * SCHEDULER_INTERVAL_MINUTES).
   */
  readonly schedulerIntervalMinutes?: number;
  /**
   * The host ports Caddy listens on (`80` / `443` for a public install —
   * ACME's HTTP and TLS-ALPN challenges need exactly those).
   */
  readonly ports: PublishedPorts;
  /** The Compose project ({@link composeProjectName}). */
  readonly project: string;
  /**
   * #696 Phase 4c — the host update agent's database login, when the agent
   * is set up: Postgres is then also published on `127.0.0.1:<dbPort>` (never
   * on another interface) for the agent on the host, and bootstrap.sh
   * creates the `caelo_agent` role from `AGENT_ROLE_PASSWORD`.
   */
  readonly agent?: ComposeAgent;
}

/** The host agent's side of the Compose file (see {@link ComposeSpec.agent}). */
export interface ComposeAgent {
  readonly dbPort: number;
  readonly dbPassword: string;
}

/** The only interface the agent's Postgres port is published on. */
export const AGENT_DB_BIND_ADDRESS = "127.0.0.1";

export function generateDockerCompose(spec: ComposeSpec): string {
  const adminMemory = spec.adminMemory ?? ADMIN_MEMORY_DEFAULT;
  const adminMemoryMiB = memoryQuantityMiB(adminMemory);
  if (adminMemoryMiB === null) {
    throw new Error(`adminMemory "${adminMemory}" is not a memory quantity (e.g. 2Gi)`);
  }
  const env = (k: string, v: string | undefined): string =>
    v ? `      ${k}: "${escapeYaml(v)}"` : "";
  for (const port of [spec.ports.http, spec.ports.https]) {
    if (!isPublishablePort(port)) throw new Error(`port ${port} is not a TCP port`);
  }
  if (!isComposeProjectName(spec.project)) {
    throw new Error(`${JSON.stringify(spec.project)} is not a Compose project name`);
  }
  if (spec.ports.http === spec.ports.https) {
    throw new Error(`HTTP and HTTPS cannot share port ${spec.ports.http}`);
  }
  if (spec.agent && !isAgentDbPort(spec.agent.dbPort)) {
    throw new Error(`agent dbPort ${spec.agent.dbPort} is not a TCP port between 1024 and 65535`);
  }
  // The admin refuses a shorter one on every /api/internal/* call (internal-jwt.ts).
  if (spec.internalSecret.length < 32) {
    throw new Error("internalSecret is shorter than 32 characters (.caelo/internal-secret.json)");
  }
  if (!/^[0-9a-f]{64}$/.test(spec.dbTlsServerCertSha256)) {
    throw new Error(
      "dbTlsServerCertSha256 is not a SHA-256 hex digest of .caelo/postgres-tls/server.crt",
    );
  }
  return `# SPDX-License-Identifier: MPL-2.0
# Generated by cms-provision — do not edit; re-run \`bunx cms-provision up\`.
# Domain: ${spec.domain}

name: ${spec.project}

services:
  ${SELF_HOSTED_DB_HOST}:
    image: postgres:16-alpine
    # #1338 — TLS with the install's own certificate for the host name
    # \`${SELF_HOSTED_DB_HOST}\` (self-hosted-db-tls.ts); every client connects with
    # verify-full. Postgres refuses a key file it does not own, and a bind
    # mount keeps the host's owner, so the entrypoint copies the pair to a
    # container-local path owned by postgres first.
    entrypoint: ${POSTGRES_TLS_ENTRYPOINT}
    # The pool budget (COMPOSE_POOL_BUDGET) is computed from max_connections.
    command: ["postgres", "-c", "max_connections=${DEFAULT_MAX_CONNECTIONS["self-hosted"]}", "-c", "ssl=on", "-c", "ssl_cert_file=${POSTGRES_TLS_RUNTIME_DIR}/server.crt", "-c", "ssl_key_file=${POSTGRES_TLS_RUNTIME_DIR}/server.key", "-c", "ssl_min_protocol_version=TLSv1.2"]
    restart: unless-stopped
    environment:
      POSTGRES_PASSWORD: "${escapeYaml(spec.postgresPassword)}"
      POSTGRES_USER: caelo
      POSTGRES_DB: caelo
      ADMIN_ROLE_PASSWORD: "${escapeYaml(spec.rolePasswords.admin)}"
      PUBLIC_ROLE_PASSWORD: "${escapeYaml(spec.rolePasswords.public)}"
      PUBLIC_STAGING_ROLE_PASSWORD: "${escapeYaml(spec.rolePasswords.publicStaging)}"
      # Recreates Postgres when its certificate is renewed (see the spec).
      CAELO_DB_TLS_SERVER_CERT_SHA256: "${spec.dbTlsServerCertSha256}"
${postgresAgent(spec.agent)}    volumes:
      - caelo-pg:/var/lib/postgresql/data
      - ./bootstrap.sh:/docker-entrypoint-initdb.d/00_bootstrap.sh:ro
      - ./${SELF_HOSTED_TLS_DIR}/${SELF_HOSTED_TLS_FILES.serverCert}:${POSTGRES_TLS_MOUNT_DIR}/server.crt:ro
      - ./${SELF_HOSTED_TLS_DIR}/${SELF_HOSTED_TLS_FILES.serverKey}:${POSTGRES_TLS_MOUNT_DIR}/server.key:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U caelo"]
      interval: 10s
      timeout: 5s
      retries: 5

  caddy:
    image: ${CADDY_IMAGE}
    # #587 — Caddy plus a loop that reloads it when a deploy changes a
    # site's _redirects.caddy import (caddy-redirects.ts).
    ${caddyRedirectReloadCommand(COMPOSE_REDIRECT_SNIPPETS)}
    restart: unless-stopped
    ports: ["${spec.ports.http}:80", "${spec.ports.https}:443"]
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caelo-caddy-data:/data
      - caelo-caddy-config:/config
      - ./output:${SITE_OUTPUT_ROOT}:ro

${adminService(spec, adminMemoryMiB, env)}

${gatewayService(spec)}

${stagingGatewayService(spec)}
${mcpAuthProxyService(spec.images)}
${schedulerService(spec)}
volumes:
  caelo-pg:
  caelo-caddy-data:
  caelo-caddy-config:
`;
}

type EnvLine = (k: string, v: string | undefined) => string;

/** Whether `port` may carry the agent's Postgres (unprivileged TCP port). */
export function isAgentDbPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

/**
 * The agent's lines in the postgres service: its role password for
 * bootstrap.sh, and the port on the host's loopback interface only — the
 * agent runs on the host, and nothing else may reach the database.
 */
function postgresAgent(agent: ComposeAgent | undefined): string {
  if (!agent) return "";
  return [
    `      AGENT_ROLE_PASSWORD: "${escapeYaml(agent.dbPassword)}"`,
    "    # The host update agent (cms-provision agent): loopback only.",
    `    ports: ["${AGENT_DB_BIND_ADDRESS}:${agent.dbPort}:5432"]`,
    "",
  ].join("\n");
}

/**
 * How a Caelo service's container starts: its image and, in dev mode, the
 * checkout. `mounts` are extra bind mounts the service needs in both modes.
 */
function serviceRuntime(
  images: ComposeImages,
  service: ReleaseService,
  devCommand: string,
  mounts: readonly string[] = [],
): string {
  const volumes = (list: readonly string[]) =>
    list.length === 0 ? [] : ["    volumes:", ...list.map((m) => `      - ${m}`)];
  if (images.mode === "dev") {
    return [
      "    # DEV MODE (cms-provision init --dev): runs the Caelo checkout this",
      "    # .caelo/ dir lives in. Contributors only — never an end-user install.",
      "    image: oven/bun:1.4.5",
      "    working_dir: /app",
      `    command: ${devCommand}`,
      ...volumes(["../..:/app", ...mounts]),
    ].join("\n");
  }
  const ref = images[service] ?? "";
  const digest = ghcrImageDigest(service, ref);
  if (!digest) {
    throw new Error(
      `${service} image ${JSON.stringify(ref)} is not ${ghcrRepository(service)}@sha256:<digest>`,
    );
  }
  // The image's own CMD starts the service; no source is mounted.
  return [`    image: ${ghcrImageRef(service, digest)}`, ...volumes(mounts)].join("\n");
}

function adminService(spec: ComposeSpec, adminMemoryMiB: number, env: EnvLine): string {
  return `  caelo-admin:
${serviceRuntime(
  spec.images,
  "admin",
  `sh -c "cd apps/admin && bunx svelte-kit sync && bun --bun vite dev --host 0.0.0.0 --port ${COMPOSE_ADMIN_PORT}"`,
  // The Owner-bootstrap token handoff: `init` writes the token to
  // `.caelo/bootstrap/pending-token.json`; the admin reads (and deletes) it
  // from `/app/.caelo/` on first boot (hooks.server.ts). Only that dir is
  // mounted — never `.caelo/` itself, which holds config.json's superuser
  // password. Without the token /setup accepts any first Owner.
  // The static site: the admin builds into it (CAELO_OUTPUT_ROOT below),
  // Caddy serves it read-only from the same host dir. On the host, so a
  // recreated admin (upgrade) keeps the published site.
  // Uploaded media (MEDIA_ROOT_DIR below) likewise lives on the host.
  [
    `./${BOOTSTRAP_DIR}:/app/.caelo`,
    `./output:${SITE_OUTPUT_ROOT}`,
    `./${MEDIA_DIR}:${MEDIA_ROOT}`,
    // Epic #1644 — both collection stores: the admin writes change files,
    // builds a Stage's releases in-process and copies them to live.
    `./${COLLECTIONS_DIR}:${COLLECTIONS_ROOT}`,
    // #1654 — where the Owner's visitor-AI keys are stored, one per environment.
    `./${VISITOR_AI_DIR}:${VISITOR_AI_ROOT}`,
    // #1896 — and the gateways' mail keys, likewise.
    `./${GATEWAY_MAIL_DIR}:${GATEWAY_MAIL_ROOT}`,
    DATABASE_CA_MOUNT,
  ],
)}
    restart: unless-stopped
    depends_on:
      postgres: { condition: service_healthy }
    mem_reservation: ${adminMemoryMiB}m
    environment:
      ADMIN_DATABASE_URL: "${dbUrl("admin_role", spec.rolePasswords.admin, "cms_admin")}"
      PUBLIC_ADMIN_DATABASE_URL: "${dbUrl("admin_role", spec.rolePasswords.admin, "cms_public")}"
      # #1329 — the staging database's plugin schemas and projection.
      PUBLIC_STAGING_ADMIN_DATABASE_URL: "${dbUrl("admin_role", spec.rolePasswords.admin, "cms_public_staging")}"
      CAELO_SECRET_KEK: "${escapeYaml(spec.caeloSecretKek)}"
      CAELO_INTERNAL_SECRET: "${escapeYaml(spec.internalSecret)}"
      # #650 / #1330 — the staging gate's key and the staging host the admin seeds.
      CAELO_STAGING_GATE_SECRET: "${escapeYaml(spec.stagingGateSecret)}"
      CAELO_STAGING_HOST: "${escapeYaml(spec.stagingHost)}"
      # #1330 — the staging gateway on the Compose network: the Stage's
      # serve check asks it whether it sees the build just written.
      CAELO_STAGING_GATEWAY_URL: "http://${COMPOSE_STAGING_GATEWAY_UPSTREAM}"
      CAELO_SITE_URL: "${escapeYaml(selfHostedSiteUrl(spec.domain, spec.ports.https))}"
      PORT: "${COMPOSE_ADMIN_PORT}"
      CAELO_OUTPUT_ROOT: "${SITE_OUTPUT_ROOT}"
      MEDIA_ROOT_DIR: "${MEDIA_ROOT}"
      ${COLLECTIONS_STAGING_STORE_ENV}: "file://${COLLECTIONS_ROOT}/staging"
      ${COLLECTIONS_LIVE_STORE_ENV}: "file://${COLLECTIONS_ROOT}/live"
      CAELO_VISITOR_AI_KEY_FILE: "${VISITOR_AI_ROOT}/live/key.json"
      CAELO_VISITOR_AI_STAGING_KEY_FILE: "${VISITOR_AI_ROOT}/staging/key.json"
      ${GATEWAY_MAIL_KEY_FILE_ENV}: "${GATEWAY_MAIL_ROOT}/live/key.json"
      ${GATEWAY_MAIL_STAGING_KEY_FILE_ENV}: "${GATEWAY_MAIL_ROOT}/staging/key.json"
      CAELO_PROVIDER: "self-hosted"
${poolEnvLines("admin")}
      NODE_ENV: production
${env("ANTHROPIC_API_KEY", spec.anthropicApiKey)}
${env("RESEND_API_KEY", spec.resendApiKey)}`;
}

function gatewayService(spec: ComposeSpec): string {
  return `  caelo-gateway:
${serviceRuntime(spec.images, "gateway", "bun run apps/api-gateway/src/server.ts", [
  DATABASE_CA_MOUNT,
  // Epic #1644 — the live collection store only, read-only.
  `./${COLLECTIONS_DIR}/live:${GATEWAY_COLLECTIONS_ROOT}/live:ro`,
  // #1654 — the live site's visitor-AI key only, read-only.
  `./${VISITOR_AI_DIR}/live:${GATEWAY_VISITOR_AI_DIR}:ro`,
  // #1896 — and the live site's mail key only, read-only.
  `./${GATEWAY_MAIL_DIR}/live:${GATEWAY_MAIL_MOUNT_DIR}:ro`,
])}
    restart: unless-stopped
    depends_on:
      postgres: { condition: service_healthy }
    environment:
      # public_role on cms_public is its only database login (#613, #635,
      # CLAUDE.md §2: the public side has no path to the authoring database).
      PUBLIC_DATABASE_URL: "${dbUrl("public_role", spec.rolePasswords.public, "cms_public")}"
      # #1329 — the live site's gateway: it refuses anything of the staging data.
      ${GATEWAY_ENVIRONMENT_ENV}: "live"
      GATEWAY_PORT: "${COMPOSE_GATEWAY_PORT}"
      ${COLLECTIONS_LIVE_STORE_ENV}: "file://${GATEWAY_COLLECTIONS_ROOT}/live"
      CAELO_VISITOR_AI_KEY_FILE: "${GATEWAY_VISITOR_AI_DIR}/key.json"
      ${GATEWAY_MAIL_KEY_FILE_ENV}: "${GATEWAY_MAIL_MOUNT_DIR}/key.json"
      # Caddy is the one proxy in front (client-ip.ts in the gateway).
      ${TRUSTED_PROXY_HOPS_ENV}: "${GATEWAY_TRUSTED_PROXY_HOPS["self-hosted"]}"
${poolEnvLines("gateway")}
      NODE_ENV: production`;
}

/**
 * #1330 — the staging gateway: the gateway's image with
 * `CAELO_GATEWAY_ENVIRONMENT=staging`. It serves the staged builds, which it
 * reads from the admin's `output/staging` mounted read-only (no other part
 * of the output, nothing writable), behind the staging gate, and staging's
 * own data: `public_staging_role` on `cms_public_staging` is its only
 * login. Caddy sends every request for the staging host here.
 */
function stagingGatewayService(spec: ComposeSpec): string {
  return `  ${COMPOSE_STAGING_GATEWAY_SERVICE}:
${serviceRuntime(spec.images, "gateway", "bun run apps/api-gateway/src/server.ts", [
  DATABASE_CA_MOUNT,
  `./output/output/staging:${STAGING_GATEWAY_STORAGE_DIR}:ro`,
  // Epic #1644 — the staging collection store only, read-only.
  `./${COLLECTIONS_DIR}/staging:${GATEWAY_COLLECTIONS_ROOT}/staging:ro`,
  // #1654 — staging's own visitor-AI key, never the live one's directory.
  `./${VISITOR_AI_DIR}/staging:${GATEWAY_VISITOR_AI_DIR}:ro`,
  // #1896 — and staging's own mail key, never the live one's directory.
  `./${GATEWAY_MAIL_DIR}/staging:${GATEWAY_MAIL_MOUNT_DIR}:ro`,
])}
    restart: unless-stopped
    depends_on:
      postgres: { condition: service_healthy }
    environment:
      PUBLIC_DATABASE_URL: "${dbUrl("public_staging_role", spec.rolePasswords.publicStaging, "cms_public_staging")}"
      ${GATEWAY_ENVIRONMENT_ENV}: "staging"
      GATEWAY_PORT: "${COMPOSE_STAGING_GATEWAY_PORT}"
      ${STAGING_STORAGE_ENV}: "file://${STAGING_GATEWAY_STORAGE_DIR}"
      ${COLLECTIONS_STAGING_STORE_ENV}: "file://${GATEWAY_COLLECTIONS_ROOT}/staging"
      CAELO_VISITOR_AI_KEY_FILE: "${GATEWAY_VISITOR_AI_DIR}/key.json"
      ${GATEWAY_MAIL_KEY_FILE_ENV}: "${GATEWAY_MAIL_MOUNT_DIR}/key.json"
      # Caddy is the one proxy in front (client-ip.ts in the gateway).
      ${TRUSTED_PROXY_HOPS_ENV}: "${STAGING_GATEWAY_TRUSTED_PROXY_HOPS["self-hosted"]}"
${poolEnvLines("gateway")}
      NODE_ENV: production`;
}

/**
 * #1328 — the MCP-Auth-Proxy: remote MCP's sign-in broker, its own
 * container so it never shares a process with visitor handlers. Remote MCP
 * needs the admin behind Google IAP, which a Compose install does not have,
 * so it runs with `CAELO_REMOTE_MCP=unavailable` and answers every request
 * but its health check with one fixed 404 (E14 a of #763: the service
 * exists on every provider, its attack surface one branch). Caddy serves it
 * on its own host (`mcp.<domain>`, caddy.ts), never on the site's origin.
 *
 * It gets no database URL, no secret and no mount: there is nothing it
 * could read. The container is locked down on top — read-only root
 * filesystem, every capability dropped, no privilege escalation — because
 * it is the Caelo service that holds operators' Google tokens wherever
 * remote MCP runs. Empty for a release recorded before the proxy shipped
 * ({@link ReleaseImages}).
 */
function mcpAuthProxyService(images: ComposeImages): string {
  if (images.mode === "release" && images["mcp-auth-proxy"] === undefined) return "";
  return `
  ${COMPOSE_MCP_AUTH_PROXY_SERVICE}:
${serviceRuntime(images, "mcp-auth-proxy", "bun run apps/mcp-auth-proxy/src/server.ts")}
    restart: unless-stopped
    read_only: true
    tmpfs: ["/tmp"]
    cap_drop: ["ALL"]
    security_opt: ["no-new-privileges:true"]
    environment:
      CAELO_PROVIDER: "self-hosted"
      ${REMOTE_MCP_MODE_ENV}: "${REMOTE_MCP_MODE["self-hosted"]}"
      MCP_AUTH_PROXY_PORT: "${COMPOSE_MCP_AUTH_PROXY_PORT}"
      # Caddy is the one proxy in front (@caelo-cms/shared client-address.ts).
      ${TRUSTED_PROXY_HOPS_ENV}: "${MCP_AUTH_PROXY_TRUSTED_PROXY_HOPS["self-hosted"]}"
      NODE_ENV: production
`;
}

/** #1140 — the Compose service that calls the admin's scheduler tick. */
export const COMPOSE_SCHEDULER_SERVICE = "caelo-scheduler";

/** Where the admin image (and the dev checkout) ships the scheduler clock. */
export const SCHEDULER_CLOCK_SCRIPT = "packages/admin-core/src/scheduler/clock.ts";

/** The admin's tick endpoint on the Compose network. */
export const COMPOSE_SCHEDULER_TICK_URL = `http://${COMPOSE_ADMIN_UPSTREAM}/api/internal/scheduler/tick`;

/**
 * #1140 — the scheduler: the self-hosted counterpart of the Cloud Scheduler
 * job on Google Cloud. Every `schedulerIntervalMinutes` it POSTs the admin's
 * `/api/internal/scheduler/tick` with an internal token (scope
 * `scheduler.tick`); the admin runs whatever its due-table says is due. The
 * clock only calls, it does no work itself, so the admin's background work
 * runs inside a request on every provider.
 *
 * It runs the admin image with another entry point (dependency-free, node
 * built-ins only) and holds only the internal secret it signs with: no
 * database URL, no KEK, no mount, read-only root filesystem, every
 * capability dropped. A rollback to a release from before #1140 renders it
 * too; that admin image has no clock script, so the container exits and
 * Docker restarts it with back-off — that release runs its work in-process.
 */
function schedulerService(spec: ComposeSpec): string {
  const minutes = parseSchedulerIntervalMinutes(spec.schedulerIntervalMinutes);
  const runtime =
    spec.images.mode === "dev"
      ? serviceRuntime(spec.images, "admin", `bun run ${SCHEDULER_CLOCK_SCRIPT}`)
      : [
          serviceRuntime(spec.images, "admin", ""),
          `    command: ["bun", "--bun", "/app/${SCHEDULER_CLOCK_SCRIPT}"]`,
        ].join("\n");
  return `
  ${COMPOSE_SCHEDULER_SERVICE}:
${runtime}
    restart: unless-stopped
    read_only: true
    tmpfs: ["/tmp"]
    cap_drop: ["ALL"]
    security_opt: ["no-new-privileges:true"]
    depends_on: [caelo-admin]
    environment:
      CAELO_INTERNAL_SECRET: "${escapeYaml(spec.internalSecret)}"
      CAELO_SCHEDULER_TICK_URL: "${COMPOSE_SCHEDULER_TICK_URL}"
      CAELO_SCHEDULER_INTERVAL_MINUTES: "${minutes}"
      NODE_ENV: production
`;
}

/**
 * A compose-network database URL, password URL-encoded and YAML-escaped.
 * #1338 — verify-full against the install's own CA (self-hosted-db-tls.ts),
 * mounted at shared `SELF_HOSTED_CA_FILE` ({@link DATABASE_CA_MOUNT}).
 */
function dbUrl(role: string, password: string, database: string): string {
  return escapeYaml(
    `postgres://${role}:${encodeURIComponent(password)}@${SELF_HOSTED_DB_HOST}:5432/${database}?${verifyFullQuery(SELF_HOSTED_CA_FILE)}`,
  );
}

/** Where the server certificate + key are bind-mounted into Postgres (host-owned). */
const POSTGRES_TLS_MOUNT_DIR = "/caelo-tls";
/** Where the entrypoint copies them, owned by postgres (Postgres refuses others' keys). */
const POSTGRES_TLS_RUNTIME_DIR = "/var/lib/postgresql/caelo-tls";
/** The Postgres entrypoint: copy the TLS pair into place, then the image's own entrypoint. */
const POSTGRES_TLS_ENTRYPOINT = JSON.stringify([
  "/bin/sh",
  "-c",
  `install -d -o postgres -g postgres -m 0700 ${POSTGRES_TLS_RUNTIME_DIR} && install -o postgres -g postgres -m 0644 ${POSTGRES_TLS_MOUNT_DIR}/server.crt ${POSTGRES_TLS_RUNTIME_DIR}/server.crt && install -o postgres -g postgres -m 0600 ${POSTGRES_TLS_MOUNT_DIR}/server.key ${POSTGRES_TLS_RUNTIME_DIR}/server.key && exec docker-entrypoint.sh "$$@"`,
  "--",
]);
/** The install's database CA, read-only, where every verify-full URL names it. */
const DATABASE_CA_MOUNT = `./${SELF_HOSTED_TLS_DIR}/${SELF_HOSTED_TLS_FILES.caCert}:${SELF_HOSTED_CA_FILE}:ro`;

function escapeYaml(s: string): string {
  // Conservative escape for double-quoted YAML strings.
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
