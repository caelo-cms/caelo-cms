# Caelo self-hosted Pulumi stack

Real Pulumi resources around the self-hosted Docker Compose generators in `packages/provisioning/src/`. Two operator paths:

| Tool             | When to use                                                       |
|------------------|--------------------------------------------------------------------|
| `cms-provision`  | Dev iteration, initial install, ad-hoc backups + Caddy regen.     |
| Pulumi (this)    | Production install with state tracking + `pulumi destroy` semantics. |

Both share the same generators, so a stack imported from one tool can be re-managed by the other.

## First-time install

```bash
cd packages/provisioning/stacks/self-hosted
pulumi stack init prod
pulumi config set caelo-self-hosted:domain example.com
pulumi config set caelo-self-hosted:ownerEmail me@example.com
# The signed release images, pinned by digest — the values `cms-provision init`
# verified and recorded in .caelo/release.json:
pulumi config set caelo-self-hosted:adminImage ghcr.io/caelo-cms/admin@sha256:<digest>
pulumi config set caelo-self-hosted:gatewayImage ghcr.io/caelo-cms/gateway@sha256:<digest>
pulumi config set caelo-self-hosted:mcpAuthProxyImage ghcr.io/caelo-cms/mcp-auth-proxy@sha256:<digest>
pulumi up
```

Pulumi mints the postgres and role passwords and the KEK, generates `docker-compose.yml` + `Caddyfile` + `bootstrap.sh` + `pending-token.json` under `.caelo/`, starts Postgres, runs the migrations and runs `docker compose up -d`. Point DNS for `<domain>`, `admin.<domain>` and `staging.<domain>` at the host. The MCP sign-in service (`caelo-mcp-auth-proxy`) runs without a public host: remote MCP needs an identity proxy in front of the admin, which self-hosted installs do not have yet, so it only answers 404 and Caddy does not expose it. After the run:

```bash
pulumi stack output bootstrapUrl
# → https://admin.example.com/setup?token=<64-hex>
```

Open that URL once Caddy has issued the cert (~30 s).

## Scheduler tick

The Compose file runs a `caelo-scheduler` container (the admin image, no database access, only the internal secret it signs with) that POSTs the admin's `/api/internal/scheduler/tick` every `schedulerIntervalMinutes` (#1140; 1–15, default 5). The admin runs its periodic work and plugin workers on that tick. Set the interval with `cms-provision init --scheduler-interval-minutes 2` (recorded in `.caelo/config.json`, which every CLI render reads) or, on an install without a `config.json`, with `pulumi config set caelo-self-hosted:schedulerIntervalMinutes 2`. The stack reads `.caelo/config.json` too, so a `pulumi up` keeps the recorded interval; a Pulumi key that disagrees with it is refused. An install from before the scheduler gets the container on its next `upgrade`, which rewrites the Compose file.

## Connection budget

The generated Compose file starts Postgres with `max_connections=100` and sizes every pool from it (#1254, docs/dev/connection-budget.md): the admin gets a cms_admin pool of 72 and a cms_public pool of 4, the gateway a pool of 2, and static builds 2 per pool. The budget bounds connections only here, because Postgres runs on a machine you size: a `cms_admin` connection in use holds about 32 MB of its memory (up to 56 MB), so the full pool needs about 2.3 GB.

## Destroy

```bash
pulumi destroy
```

Tears down the compose stack with `-v`, deleting all volumes (Postgres + Caddy data). The generated files are removed too.

## Why this exists alongside `cms-provision`

The `cms-provision` CLI is the contributor-friendly path — runs without Pulumi installed, fast iteration on the generators themselves. The Pulumi stack is the **production wrapper**: it exposes a real resource graph for drift detection (operators can see what changed since last `up`), supports `--target` for surgical updates, and gives P15's GCP / AWS / Azure adapters a sibling `stacks/<provider>/` shape to slot into.

Cloud variants in P15 will follow the same pattern: each provider is a sibling Pulumi project under `stacks/`, sharing the compose + Caddyfile generators where applicable and adding provider-specific resources (Cloud SQL, RDS, etc.) on top.
