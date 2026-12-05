# Caelo GCP provider stack

Pulumi stack provisioning Caelo on GCP managed services. Implements the shared `CloudAdapterInputs` / `CloudAdapterOutputs` contract from `packages/provisioning/src/adapter.ts` so the `cms-provision pulumi-output-sync` step consumes the outputs the same way it does for self-hosted, AWS, and Azure.

## What it provisions per environment

| Concern | GCP resource |
|---|---|
| Managed Postgres | Cloud SQL Postgres 16 (REGIONAL HA in production, ZONAL elsewhere) + automated backups + PITR + private IP only |
| Blob storage | Two GCS buckets (`<project>-caelo-<env>-media`, `<project>-caelo-<env>-static`) with uniform bucket-level access |
| CDN | Global HTTPS load balancer + Cloud CDN backend bucket: `<domain>` serves the static bucket as files, `/api/*` goes to the gateway, `admin.<domain>` to the IAP-gated admin |
| Container runtime | Four Cloud Run services (admin / gateway / orchestrator / runner) |
| Secret store | Secret Manager: postgres-password (admin_role) + secret-kek (Pulumi); internal-secret, tool-approval-secret and public-role-password (created by the CLI before `pulumi up`, see `src/runtime-secrets.ts`). Cloud Run reads each as a `secretKeyRef`; database URLs carry no password. The gateway's service account reads only `public-role-password` (#613, #635: the gateway has no cms_admin login). |
| Edge-log sink | Cloud Logging project sink → BigQuery dataset `<env>_edge_logs` (queryable by P12A analytics plugin) |
| Scheduler tick (CLI-owned, #1140) | One Cloud Scheduler job `caelo-<env>-scheduler-tick` starts the Workflows workflow of the same name every `schedulerIntervalMinutes` (1–15, default 5; `--scheduler-interval-minutes` on the installer, recorded in install.json). The workflow signs an IAP credential as `caelo-<env>-scheduler` and POSTs the admin's `/api/internal/scheduler/tick`, which runs the due periodic work and plugin workers. Set up by the installer and `upgrade` (`src/scheduler-setup.ts`), not by this stack. |

The Caelo runtime never knows it's on GCP — every Cloud Run service consumes plain `DATABASE_URL` / `MEDIA_STORAGE_URL` / `SECRETS_PROVIDER` env vars.

## First-time install

```bash
cd packages/provisioning/stacks/gcp
pulumi stack init prod
pulumi config set caelo-gcp:domain example.com
pulumi config set caelo-gcp:ownerEmail me@example.com
pulumi config set caelo-gcp:project my-gcp-project
# Required (#607): no default, fixed after install.
pulumi config set caelo-gcp:region europe-west1

# Optional: scale up. Every service's pool size and maximum instances are
# computed from the database tier's memory and max_connections
# (docs/dev/connection-budget.md). With nothing set, the default
# db-f1-micro (614 MB, max_connections 100) holds 1 admin instance with a
# cms_admin pool of 4 and 6 gateway instances; a larger tier brings up to
# 4 admin and 10 gateway instances by itself. Set the counts only for more than that: a
# scale-out the server cannot hold fails at preview with the connections
# or the memory it needs.
# pulumi config set caelo-gcp:cloudSqlTier db-custom-2-7680
# pulumi config set caelo-gcp:maxConnections 200
# pulumi config set caelo-gcp:adminMaxInstances 8

# Build + push images. Operator does this once + on every release.
gcloud auth configure-docker us-central1-docker.pkg.dev
gcloud builds submit ... --tag us-central1-docker.pkg.dev/$PROJECT/caelo/admin:latest
# Repeat for gateway, orchestrator, runner.

# The stack references two secrets it does not create (the CLI wizard and
# `upgrade` create them; a direct `pulumi up` needs them first). Values go
# on stdin, never argv. Match --replication-policy to the stack's
# secretReplication config (`automatic` or `user-managed --locations=<region>`).
for s in internal-secret tool-approval-secret; do
  openssl rand -hex 32 | tr -d '\n' | gcloud secrets create "caelo-production-$s" \
    --project=$PROJECT --replication-policy=automatic --data-file=-
done

# Bring the stack up.
pulumi up

# Sync outputs into cms_admin.provisioning_outputs so the admin's
# /settings/dns page surfaces the required DNS records.
CAELO_INTERNAL_SECRET=$(gcloud secrets versions access latest \
    --secret=caelo-production-internal-secret --project=$PROJECT) \
  CAELO_ADMIN_URL=https://admin.example.com \
  bunx cms-provision pulumi-output-sync --environment production
```

The stack outputs the setup address without a token. The installer mints the
Owner setup token at the end of the install, stores it in Secret Manager for the
admin, and prints the link (`src/owner-setup-token.ts`). A plain `pulumi up` has
no token: `/setup` refuses until there is one. Get the link, or a new one after
its 24 hours:

```bash
bunx @caelo-cms/provisioning setup-link --project <gcp-project-id>
```

Open after the domain's and the admin's DNS A records point at the load balancer IP and the managed certificate is active.

## Uploaded SVGs download instead of opening

Opening an SVG's URL on the live site (for example `https://<domain>/_assets/logo.<hash>.svg`) downloads the file. It still renders normally in pages. The other providers send a sandboxing CSP on SVG responses. This stack cannot: GCS serves only a fixed set of metadata headers, the backend bucket's custom headers apply to every file including pages, and the URL map's site path matcher holds the redirect rules, which cannot coexist with per-extension route rules. So the publisher stores SVGs with `Content-Disposition: attachment`, and the backend bucket adds `X-Content-Type-Options: nosniff` to every response (#891). `cms-provision upgrade` patches the SVGs already live and purges Cloud CDN once. If the upgrade warns that this step failed, the next Publish live rewrites every SVG. After that, purge the CDN with `gcloud compute url-maps invalidate-cdn-cache <url-map> --path="/*" --global`.

## v1 limitations (P15 review-pass items)

- **Container image build pipeline** — operators push via `gcloud builds submit` for v1. A unified `cms-provision build-images --provider gcp` lands later.
- **Per-locale managed SSL certs** — operator creates via `gcloud compute ssl-certificates create` per locale subdomain for v1. Auto-provisioning lands alongside the LB.
- **DNS records** — `dnsRecordsRequired` includes a `<gcp-load-balancer-ip>` placeholder; the DNS UI shows the right hostname/type for the operator to fill in once the LB IP exists.

## Destroy

```bash
pulumi destroy
```

Tears down all resources except buckets in production (operator removes via `gsutil rm -r gs://<bucket>` then re-applies destroy). Dev/staging set `forceDestroy: true`.
