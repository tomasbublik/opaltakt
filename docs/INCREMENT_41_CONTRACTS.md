# Increment 41 — production deployment (frozen contracts)

Goal: make OpalTakt deployable as a single small internet-facing box (Docker Compose:
Caddy + API + PostgreSQL) behind Microsoft Entra sign-in, provisioned by Pulumi, with the
application hardened for exposure to the open internet.

Version after this increment: **0.41.0**.

This repository is **public**. Nothing deployment-specific may be committed: no AWS
account ids, ARNs, IP addresses, real domain names, tenant/client ids, company names, or
secrets. Examples use `opaltakt.example.com`. Real stack configuration lives in a separate
private directory outside this repo.

Existing invariants stay in force: GET-only towards OpenProject; `DATABASE_URL`, `PORT`
and `OSP_AUTH` have no default; `CLAUDE.md` database guardrail.

## 1. Environment variables (new)

| Variable | Meaning |
| --- | --- |
| `OSP_ENV` | `production` turns on production mode. Anything else / unset = development. |
| `OSP_TRUST_PROXY` | Number of trusted reverse-proxy hops (integer ≥ 0, default 0). Passed to Fastify `trustProxy` so `req.ip` is the real client behind Caddy. |
| `OSP_VAULT_PASSPHRASE` | Optional. When set and the vault is initialised, the API unlocks the vault at boot. |
| `OSP_RATE_LIMIT` | `on` / `off`. Default: `on` in production mode, `off` otherwise. |
| `OSP_EXPORTS_DIR` | Directory for generated PDFs / JSON snapshots. Default unchanged (`<repo>/exports`). |
| `OSP_AUDIT_RETENTION_DAYS` | Audit rows older than this are pruned at boot and daily. Default 365. |
| `HOST` | Existing; default stays `127.0.0.1`. The container sets `0.0.0.0`. |

## 2. Production mode (`OSP_ENV=production`) — fail closed at boot

The API refuses to start (clear error, never echoing a secret) unless **all** hold:

- `OSP_AUTH=entra` (`none` is refused).
- `OSP_PUBLIC_URL` is `https://…`.
- `OSP_TRUST_PROXY` ≥ 1.

In production mode additionally:

- Session and login cookies are `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`
  (verify the existing implementation; fix if not).
- `GET /api/data/export?include_credentials=1` → **403** `CREDENTIAL_EXPORT_DISABLED`.
  Export without credentials keeps working. The web UI hides/disables the option when the
  server reports production mode (see §7).
- Error responses never include stack traces or internal messages for 5xx (already true —
  keep).

## 3. Vault auto-unlock

At boot, after migrations: if `OSP_VAULT_PASSPHRASE` is set and the vault is initialised,
unlock it. On a wrong passphrase: log one error (never the value) and continue **locked**
(no crash loop); `/health` stays ok. If the vault is not initialised: do nothing — first
setup stays an explicit Planner action in the UI. The variable is deleted from
`process.env` after it is read. Manual lock/unlock endpoints keep working.

## 4. Rate limiting (`@fastify/rate-limit`, in-memory store)

Keyed by `req.ip`. Registered before the auth gate so unauthenticated floods are limited.

| Scope | Limit |
| --- | --- |
| `GET /api/auth/login`, `GET /api/auth/callback` | 20 / minute / IP |
| vault unlock / setup / reset endpoints | 10 / minute / IP |
| everything else | 600 / minute / IP |

Over the limit → **429** with the standard error envelope, code `RATE_LIMITED`, and a
`Retry-After` header. Requests carrying the valid internal header (`x-osp-internal-auth`)
are exempt. `/health` is exempt.

## 5. Security headers and CSRF

API responses (every route) carry: `X-Content-Type-Options: nosniff`,
`X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
`Cross-Origin-Resource-Policy: same-origin`, and `Cache-Control: no-store` for `/api/*`
(unless a route already sets its own, e.g. file downloads). No CORS is enabled — the app
is same-origin only.

**Origin check (CSRF):** in `entra` mode every request with a method other than
`GET`/`HEAD`/`OPTIONS` must carry an `Origin` header equal to the origin of
`OSP_PUBLIC_URL`; when `Origin` is absent, `Referer` must start with that origin. Otherwise
**403** `BAD_ORIGIN`, decided in `onRequest` before body parsing. Exempt: requests with the
valid internal header. Not enforced in `none` mode.

HSTS and the Content-Security-Policy of the SPA are set by the reverse proxy (§8).

## 6. Audit log

Table `audit_log` (migration `0007`, Drizzle schema + repository in `packages/db`):

| Column | Type | Notes |
| --- | --- | --- |
| `id` | bigserial / identity PK | |
| `at` | isoTimestamp, not null, indexed | |
| `event` | text, not null | `login_success`, `login_failed`, `logout`, `access_denied`, `request` |
| `actor_oid` | text null | Entra object id |
| `actor_name` | text null | display name / UPN from the session |
| `role` | text null | `Planner` / `Viewer` |
| `method` | text null | |
| `route` | text null | the route **pattern** (`/api/sprints/:id/activate`), never the raw URL |
| `params` | jsonbText null | route params only (ids) |
| `status` | integer null | response status code |
| `ip` | text null | |
| `detail` | text null | short machine reason (`NO_ROLE`, `FORBIDDEN_ROLE`, `BAD_ORIGIN`, IdP error code) |

Written for: every sign-in outcome, logout, every 401-after-session / 403 denial, and every
completed request whose method is not `GET`/`HEAD`/`OPTIONS` (any mode; in `none` mode the
actor is null). **Never** recorded: request bodies, query strings, cookies, tokens,
passphrases. Each row is also emitted as one structured log line (`{ audit: true, … }`).
Writing the audit row must never fail the request (errors are logged and swallowed).
Internal-header requests are recorded with `actor_name = "system"`.

`GET /api/audit?limit=<1..500, default 100>&before=<id>` — access `planner` — returns
`{ entries: AuditEntry[], next_before: number | null }`, newest first. Contract type
`AuditEntry` in `packages/contracts`. No UI in this increment.

The `audit_log` table is **excluded** from JSON export/import (it is an operational log).

## 7. `GET /api/auth/me` and `GET /api/version` additions

`GET /api/version` gains `production: boolean`. The web client uses it to hide the
"include credentials" export option. No other web behaviour changes.

## 8. Container images and reverse proxy (`deploy/`)

Two images, both `linux/arm64` and `linux/amd64` buildable:

- **`opaltakt-api`** — `deploy/api.Dockerfile`. Node 24, pnpm workspace install limited to
  what `@osp/api` needs, Playwright Chromium + its system libraries for PDF rendering, runs
  as a non-root user, `HOST=0.0.0.0`, `PORT=3001` supplied by compose (not baked as a
  default in code), entrypoint starts `apps/api/src/index.ts` through `tsx` without watch.
  `HEALTHCHECK` on `/health`.
- **`opaltakt-web`** — `deploy/web.Dockerfile`. Stage 1 builds `apps/web` (`vite build`);
  stage 2 is `caddy:2-alpine` with the build in `/srv` and `deploy/Caddyfile`.

`deploy/Caddyfile` (domain from `{$OSP_DOMAIN}`, ACME e-mail from `{$OSP_ACME_EMAIL}`):

- automatic HTTPS (Let's Encrypt), HTTP→HTTPS redirect, HTTP/2+3;
- `/api/*` → `reverse_proxy api:3001` (SSE-friendly: `flush_interval -1`);
- everything else: static files from `/srv` with SPA fallback to `/index.html`; hashed
  assets `Cache-Control: public, max-age=31536000, immutable`, `index.html` `no-cache`;
- `/health` is **not** proxied to the outside (answer 404);
- headers on every response: `Strict-Transport-Security: max-age=31536000; includeSubDomains`,
  `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: strict-origin-when-cross-origin`,
  `Permissions-Policy: camera=(), microphone=(), geolocation=()`,
  `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self' https://login.microsoftonline.com; object-src 'none'`;
  the `Server` header is removed;
- request body limit 25 MB; access log as JSON to stdout.

To satisfy that CSP the web app must not load anything from a third-party origin: the
Inter font is self-hosted (`@fontsource-variable/inter` or equivalent), the Google Fonts
`<link>`s are removed from `apps/web/index.html`.

`deploy/compose.yaml` — services `web` (ports 80, 443/tcp, 443/udp; volume `caddy_data`),
`api`, `postgres` (`postgres:17-alpine`, **no published port**, data on a bind mount under
`${OSP_DATA_DIR}`), one internal network. Hardening on `api` and `web`: `read_only: true`
with tmpfs where needed, `cap_drop: [ALL]` (+ `NET_BIND_SERVICE` for web),
`security_opt: [no-new-privileges:true]`, memory limits, `restart: unless-stopped`,
json-file log rotation. Images referenced as `${OSP_IMAGE_REGISTRY}/opaltakt-api:${OSP_VERSION}`.
The API connects as a dedicated non-superuser role that owns the application database
(created by an init script); the Postgres superuser password is separate.
All secrets come from an `env_file` (`${OSP_ENV_FILE}`), never from the compose file.

`deploy/env.example` documents every variable with placeholder values only.

`deploy/bin/` (POSIX sh / bash, run on the host):

- `backup.sh` — `pg_dump -Fc` from the postgres container, streamed to
  `s3://$OSP_BACKUP_BUCKET/db/<UTC timestamp>-<version>.dump` with server-side encryption;
  non-zero exit on any failure; prints the object key.
- `restore.sh <s3 key | local file>` — stops `api`, restores into the application
  database (`--clean --if-exists --no-owner`), starts `api`. Requires `--yes`.
- `render-env.sh` — reads every parameter under `$OSP_SSM_PREFIX` from SSM Parameter Store
  (with decryption) and writes the env file with mode `0600`.
- `deploy.sh <version>` — backup, `render-env.sh`, `docker compose pull`, `up -d`, waits
  for health, prints the running version.

`deploy/README.md` — operator runbook (first install, release, rollback, restore drill,
secret rotation). `.dockerignore` at the repo root.

## 9. Infrastructure as code (`infra/`, Pulumi, TypeScript)

A standalone Pulumi project (own `package.json`, **not** part of the pnpm workspace).
All environment-specific values are stack config; stack files (`Pulumi.<stack>.yaml`) are
git-ignored and kept in a private directory (use `pulumi --config-file`).
`infra/Pulumi.example.yaml` shows the shape with placeholders.

Config keys (namespace `opaltakt`): `domain` (required), `acmeEmail` (required),
`instanceType` (default `t4g.small`), `rootVolumeGb` (20), `dataVolumeGb` (20),
`createVpc` (true), `subnetId` / `vpcId` (required when `createVpc` is
false), `allowedCidrs` (default `["0.0.0.0/0"]`), `backupRetentionDays` (60),
`alarmEmail` (optional), `appVersion` (image tag to run), `swapGb` (2).

Resources:

- optional dedicated VPC: one public subnet, internet gateway, route table; no NAT;
- security group: ingress 80/tcp, 443/tcp, 443/udp from `allowedCidrs`; **no SSH**; egress all;
- IAM role + instance profile, least privilege: `AmazonSSMManagedInstanceCore`; pull from
  the two ECR repositories only; `s3:PutObject`/`GetObject`/`ListBucket` on the backup
  bucket only; `ssm:GetParametersByPath`/`GetParameter` on the stack's parameter prefix
  only; `kms:Decrypt` restricted via `kms:ViaService` to SSM; CloudWatch Logs write to the
  stack's log group only;
- ECR repositories `opaltakt-api`, `opaltakt-web`: scan on push, immutable tags, lifecycle
  keeping the last 15 images;
- S3 backup bucket: SSE (AES256 or KMS), versioning on, all four public-access blocks on,
  bucket policy denying non-TLS access, lifecycle expiring current objects after
  `backupRetentionDays` and non-current versions after 30 days, abort incomplete uploads
  after 7 days; `retainOnDelete`;
- encrypted gp3 data volume (separate from root, `retainOnDelete`, `protect`) attached to
  the instance; encrypted gp3 root volume;
- EC2 instance: latest Amazon Linux 2023 arm64/x86_64 AMI resolved from the public SSM
  parameter matching the instance type's architecture; IMDSv2 required, hop limit 1;
  detailed monitoring off; user data (cloud-init) that installs Docker + compose plugin, formats (only if
  blank) and mounts the data volume, creates swap, enables automatic security updates,
  installs the `deploy/` files and systemd units (compose stack; nightly backup timer),
  and never contains a secret; `userDataReplaceOnChange` false;
- Elastic IP associated with the instance;
- SSM parameters under `/opaltakt/<stack>/`: generated `POSTGRES_PASSWORD`,
  `OSP_DB_PASSWORD`, `OSP_SESSION_SECRET` (SecureString, from `@pulumi/random`), plus plain
  non-secret parameters. `OSP_ENTRA_CLIENT_SECRET` and `OSP_VAULT_PASSPHRASE` are **not**
  managed by Pulumi — the operator puts them with `aws ssm put-parameter` so they never
  enter Pulumi state;
- CloudWatch: log group (retention 90 days), alarms for instance status check and CPU,
  optional SNS e-mail subscription.

Outputs: public IP, instance id, ECR repository URLs, backup bucket name, SSM prefix.

`infra/README.md` — bootstrap, `pulumi preview/up`, moving to another account.

## 10. Ownership of files (parallel work)

| Specialist | Owns |
| --- | --- |
| Backend | `apps/api/**`, `packages/db/**`, `packages/contracts/**`, root `README.md` env table rows for §1 |
| Container/web | `deploy/**`, `.dockerignore`, `apps/web/**` |
| Infra | `infra/**`, `.gitignore` additions for Pulumi |

Nobody edits another specialist's files; cross-cutting needs are reported back.
