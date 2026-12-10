# OpalTakt — deployment runbook

One small machine, three containers (Docker Compose): **web** (Caddy: TLS, the
static SPA, reverse proxy for `/api/*`), **api** (Fastify + headless Chromium
for PDFs) and **postgres** (PostgreSQL 17). Contract:
[`docs/INCREMENT_41_CONTRACTS.md`](../docs/INCREMENT_41_CONTRACTS.md) §8.

This repository is public. Nothing in `deploy/` names a real domain, account,
address or secret — every example uses `opaltakt.example.com`. Real values live
in SSM Parameter Store and in the private stack configuration.

```
deploy/
  api.Dockerfile        opaltakt-api image
  web.Dockerfile        opaltakt-web image (Vite build + Caddy)
  Caddyfile             TLS, headers, CSP, /api proxy, SPA fallback
  compose.yaml          the production stack
  compose.local.yaml    override: plain HTTP on localhost, images built locally
  env.example           every variable, placeholders only
  env.local.example     ready-to-use values for the local stack
  postgres-init/        creates the non-superuser application role + database
  pdf-smoke.mjs         "can Chromium render a PDF here?" (build + deploy check)
  bin/
    lib.sh              shared helpers (sourced)
    compose.sh          docker compose with the right project/env file
    render-env.sh       SSM Parameter Store -> env file (0600)
    backup.sh           pg_dump -> S3 (or --local <dir>)
    restore.sh          dump -> application database (needs --yes)
    deploy.sh           backup, render, pull, up, health, version
```

## 1. What the host must provide

| What | Where | Notes |
| --- | --- | --- |
| Docker Engine ≥ 25 with the compose plugin ≥ 2.24 | — | |
| AWS CLI v2, `python3`, `bash` | — | the instance role supplies credentials |
| These files | `/opt/opaltakt/` | a copy of this directory (`/opt/opaltakt/bin/deploy.sh`, `/opt/opaltakt/compose.yaml`, …); the scripts locate everything relative to themselves, so the path itself is free |
| Bootstrap settings (not secret) | `/etc/opaltakt/host.env` | see below |
| Rendered env file | `/etc/opaltakt/opaltakt.env` | written by `render-env.sh`, mode 0600, root |
| Data volume | `$OSP_DATA_DIR` (e.g. `/data/opaltakt`) | `postgres/` `exports/` `tmp/` `pre-restore/` — created by `deploy.sh` |

`/etc/opaltakt/host.env` (plain `KEY=VALUE`, written at provisioning time):

```
OSP_SSM_PREFIX=/opaltakt/<stack>
AWS_REGION=<region>
# optional: OSP_ENV_FILE=/etc/opaltakt/opaltakt.env
```

Everything else is a parameter under `$OSP_SSM_PREFIX` — one parameter per
variable, the last path segment being the variable name. [`env.example`](env.example)
is the complete list. Two of them are put there **by the operator**, never by
the infrastructure code (so they never enter its state):

```bash
aws ssm put-parameter --type SecureString --name /opaltakt/<stack>/OSP_ENTRA_CLIENT_SECRET --value '…'
aws ssm put-parameter --type SecureString --name /opaltakt/<stack>/OSP_VAULT_PASSPHRASE   --value '…'   # optional
```

Scripts run as **root** (they talk to Docker and write `/etc/opaltakt`). They
are `set -euo pipefail`, never `source` a configuration file, and never print a
value — only variable names.

Fixed numeric users inside the containers: `10001` (api), `10002` (web),
`70` (postgres). `deploy.sh` gives `postgres/` to `70:70` (mode 0700) and
`exports/` to `10001:10001`.

The systemd units (`opaltakt.service`, the nightly `opaltakt-backup.timer`) and
the `opaltakt-run` / `opaltakt-sync` helpers that export `host.env` and refresh
this directory on the machine belong to the infrastructure code — see
`infra/README.md`. Anything they run boils down to the scripts in `bin/`:
`compose.sh up -d --remove-orphans`, `backup.sh`, `deploy.sh <version>`.

The containers also carry `restart: unless-stopped`, so they come back after a
reboot or a Docker restart on their own.

## 2. Building and publishing the images

From a clean checkout of the tag being released (the build context is the
repository root; `.dockerignore` keeps secrets, data and `infra/` out of it):

```bash
VERSION="$(node -p "require('./package.json').version")"      # e.g. 0.41.0
COMMIT="$(git rev-parse --short HEAD)"
NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
REGISTRY=registry.example.com/opaltakt                         # your registry

for image in api web; do
  docker buildx build --platform linux/arm64 \
    -f "deploy/$image.Dockerfile" \
    --build-arg OSP_VERSION="$VERSION" --build-arg OSP_COMMIT="$COMMIT" --build-arg OSP_BUILD_TIME="$NOW" \
    -t "$REGISTRY/opaltakt-$image:$VERSION" --push .
done
```

- `--platform linux/amd64` (or both, comma-separated) works too. When the API
  image is cross-built under emulation, add `--build-arg OSP_SKIP_PDF_SMOKE=1`
  if the emulator cannot run Chromium; `deploy.sh` runs the same check on the
  real machine anyway.
- The version of record is the root `package.json`. `OSP_VERSION` is only the
  tag and is cross-checked: a build whose `OSP_VERSION` is neither the
  `package.json` version nor `<that version>-<suffix>` fails.
- There is no `.git` in the build context. `OSP_COMMIT` becomes `OSP_GIT_SHA`
  in the API image (`GET /api/version` → `git_sha`) and is compiled into the
  web bundle (the version badge). `OSP_BUILD_TIME` is recorded as an image
  label and as the `OSP_BUILD_TIME` environment variable.
- Tags are immutable in the registry: a fix is a new version.

## 3. First install

1. Provision the machine (`infra/`), which installs Docker, mounts the data
   volume, writes `/etc/opaltakt/host.env` and copies the contents of
   `deploy/` to `/opt/opaltakt/`.
2. Point the DNS record of the domain at the machine's public address **before**
   the first start — Caddy needs it to obtain the certificate (ports 80 and 443
   must be reachable from the internet).
3. Register the application in Microsoft Entra ID with the redirect URI
   `https://<domain>/api/auth/callback`; put `OSP_ENTRA_CLIENT_SECRET` (and,
   if wanted, `OSP_VAULT_PASSPHRASE`) into SSM as shown above.
4. Push the images (§2).
5. On the machine (through SSM Session Manager — there is no SSH):

   ```bash
   sudo /opt/opaltakt/bin/deploy.sh 0.41.0
   ```

   On a first install there is no database yet, so the backup step is skipped
   automatically. PostgreSQL initialises its data directory and
   `postgres-init/10-app-role.sh` creates the application role (a plain
   `LOGIN` role — no superuser, no `CREATEDB`, no `CREATEROLE`) and the
   database it owns. The API applies the schema migrations when it boots.
6. Open `https://<domain>/`, sign in as a Planner and create the vault
   passphrase (first setup is always an explicit action in the UI). To have
   the vault unlocked automatically after restarts, store the same passphrase
   as `OSP_VAULT_PASSPHRASE` and run `deploy.sh <same version>` again.

## 4. Release

```bash
sudo /opt/opaltakt/bin/deploy.sh <version>
```

In order: a verified backup to S3 (`db/<UTC>-<running version>-pre-<new>.dump`)
→ `render-env.sh --version <version>` → registry login and `pull` → `up -d`
(the API migrates the schema at boot) → waits for the API healthcheck → renders
a test PDF in the API container → prints `/api/version` of the running process.
Any failing step stops the script with a non-zero status; nothing is deployed
when the backup fails.

Day-to-day:

```bash
sudo /opt/opaltakt/bin/compose.sh ps
sudo /opt/opaltakt/bin/compose.sh logs -f --tail 100 api
sudo /opt/opaltakt/bin/backup.sh            # prints the S3 key
```

## 5. Rollback

- **The new version did not change the schema** (no new migration):

  ```bash
  sudo /opt/opaltakt/bin/deploy.sh <previous version>
  ```

- **The new version migrated the schema**: the old code must get the old
  database back. Use the backup `deploy.sh` took right before the release (its
  key was printed; `aws s3 ls s3://<bucket>/db/` lists them):

  ```bash
  sudo /opt/opaltakt/bin/deploy.sh <previous version> --skip-backup
  sudo /opt/opaltakt/bin/restore.sh db/<UTC>-<previous>-pre-<new>.dump --yes
  ```

  Everything entered since that backup is lost — `restore.sh` first writes a
  safety dump of the current state to `$OSP_DATA_DIR/pre-restore/` in case it
  is needed.

## 6. Restore, and the restore drill

```bash
sudo /opt/opaltakt/bin/restore.sh <s3 key | s3://bucket/key | local file> --yes
```

`restore.sh` verifies the dump, writes a safety dump, stops `api`, and then —
in **one transaction**, as the application role — drops everything that role
owns and restores the dump (`pg_restore --clean --if-exists --no-owner`). An
error rolls everything back and leaves the database as it was. `api` is started
again either way.

Dropping first is deliberate: a table added by a newer migration is not in an
older dump, would survive a plain `--clean` restore, and would then collide
when that migration runs again.

**Drill (quarterly, and after every change to the backup path)** — prove that
last night's backup restores, without touching production data:

```bash
# on any machine with Docker and this repository checked out
aws s3 cp s3://<bucket>/db/<latest>.dump /tmp/drill.dump
cp deploy/env.local.example /tmp/drill.env
export OSP_ENV_FILE=/tmp/drill.env OSP_HOST_ENV=/nonexistent \
       OSP_COMPOSE_PROJECT=opaltakt_drill OSP_DATA_DIR=/tmp/drill-data \
       OSP_COMPOSE_FILES="$PWD/deploy/compose.yaml:$PWD/deploy/compose.local.yaml"
deploy/bin/compose.sh up -d --build
deploy/bin/restore.sh /tmp/drill.dump --yes --no-safety-dump
curl -s http://127.0.0.1:18480/api/sprints | head -c 300      # the real sprints are there
deploy/bin/compose.sh down -v && rm -f /tmp/drill.dump /tmp/drill.env
```

Record the date, the dump's key and the outcome.

`backup.sh` itself refuses to call something a backup unless `pg_restore` can
list it and the uploaded object has the same size as the local file. (It
spools the dump to `$OSP_DATA_DIR/tmp` before uploading rather than piping
`pg_dump` straight into S3: a pipe would leave a truncated object behind when
the dump dies half-way, and the instance role cannot delete objects.)

## 7. Secret rotation

All secrets are SSM parameters. The pattern is always: change the parameter,
then `sudo /opt/opaltakt/bin/deploy.sh <running version>` (which
re-renders the env file and recreates the containers whose environment
changed).

| Secret | Extra steps / effect |
| --- | --- |
| `OSP_SESSION_SECRET` | none — everybody is signed out |
| `OSP_ENTRA_CLIENT_SECRET` | create the new client secret in Entra first, deploy, then delete the old one |
| `OSP_VAULT_PASSPHRASE` | must equal the vault's real passphrase; a wrong value leaves the vault locked (the API still boots) |
| `OSP_DB_PASSWORD` | the init script runs only once, so change the role **first**, then deploy — see below |
| `POSTGRES_PASSWORD` | same idea, for the superuser — see below |

Database passwords — the new value is read from a prompt, never typed on a
command line:

```bash
# application role (use `postgres` instead of `opaltakt` for the superuser)
sudo /opt/opaltakt/bin/compose.sh exec postgres psql -U postgres -c '\password opaltakt'
aws ssm put-parameter --overwrite --type SecureString --name /opaltakt/<stack>/OSP_DB_PASSWORD --value '…'
sudo /opt/opaltakt/bin/deploy.sh <running version>
```

Between the first and the last command the API keeps its open connections but
cannot open new ones — do the three steps in one go. Values may contain
anything except a single quote or a newline (`render-env.sh` refuses those,
naming the variable); `DATABASE_URL` is derived with proper percent-encoding.

TLS certificates renew themselves (Caddy). They live in the `caddy_data`
volume — keep it, or the next start requests new ones and may hit the CA's
rate limit.

## 8. Hardening summary

- **Network**: only `web` publishes ports (80, 443/tcp, 443/udp). `api` and
  `postgres` are reachable on the compose network only; `postgres` has no
  `ports:` at all. `/health` answers 404 from outside.
- **All three containers**: non-root user, read-only root filesystem (tmpfs
  for scratch), every capability dropped, `no-new-privileges`, memory and pid
  limits, rotated json-file logs. `web` keeps `NET_BIND_SERVICE` in its
  bounding set as the contract asks, but runs as uid 10002 without any
  effective capability — binding 80/443 is permitted by the container-local
  sysctl `net.ipv4.ip_unprivileged_port_start=0`.
- **Database**: the API connects as a role that owns one database and nothing
  else. The superuser password is given to the `postgres` container only (it is
  blanked in the API's environment).
- **Headers**: HSTS, `nosniff`, `X-Frame-Options: DENY`, `Permissions-Policy`
  and the CSP are set by Caddy on every response and *replace* the API's own
  copies; `Referrer-Policy` defaults to `strict-origin-when-cross-origin` and
  the API's stricter `no-referrer` wins on `/api/*`. `Server` and `Via` are
  removed. (Known gap: Caddy's built-in HTTP→HTTPS redirect, a bodiless 308,
  still says `Server: Caddy`.)
- **CSP**: `script-src 'self'` — the web build has no inline script and loads
  nothing from another origin (the Inter font is bundled). `web.Dockerfile`
  fails the build if that stops being true.
- **Access log**: JSON on stdout; cookies and `Authorization` are redacted by
  Caddy, the sign-in callback's `code`/`state` query values by the Caddyfile.

### Chromium sandbox

PDFs are rendered by Playwright's headless Chromium inside the `api` container.
Chromium's own sandbox needs either a setuid-root helper (impossible with
`no-new-privileges`) or unprivileged user namespaces — which Docker's default
seccomp profile blocks, on purpose. Verified in this image: with the default
profile a sandboxed launch fails (“Chromium sandboxing failed”); with user
namespaces allowed it works.

So there are two honest options:

| | A — container is the sandbox (**default**) | B — Chromium sandbox on (opt-in) |
| --- | --- | --- |
| Launch | Playwright default (`--no-sandbox`) | `chromiumSandbox: true` |
| seccomp | Docker's default profile | custom profile that additionally allows `clone`/`unshare`/`setns` with `CLONE_NEWUSER` |
| Protects against | — | a renderer exploit reaching the API process's memory (database URL, vault key) |
| Costs | a compromised renderer is as powerful as the API process | user-namespace creation becomes available to **everything** in the container, including the internet-facing Node process — the kernel attack surface Docker's profile exists to close |

**A is the default** because of what is being rendered: the HTML is generated
by the API itself from its own database with every value escaped, it is loaded
with `setContent` (no navigation), and it needs neither scripts nor the
network. An attacker would need an escaping bug *and* a renderer exploit, and
would gain what the API process already has; the container around both is
non-root, read-only, capability-less and `no-new-privileges`, on Docker's
default seccomp profile. Option B trades that for a weaker container boundary
around the process that actually faces the internet.

Recommended regardless of the option (API-side, cheap, removes most of the
renderer's attack surface): create the page with `javaScriptEnabled: false`
and abort every network request (`page.route('**/*', r => r.abort())`).

To switch to B:

1. the API must launch with `chromium.launch({ chromiumSandbox: true })` when
   `OSP_CHROMIUM_SANDBOX=on` (`pdf-smoke.mjs` already honours that variable);
2. take the default seccomp profile of the Docker version on the host
   (`profiles/seccomp/default.json` in the Moby source tree) and add one rule
   allowing `clone`, `unshare` and `setns` unconditionally; install it as
   `/opt/opaltakt/seccomp-chromium.json`;
3. set the parameters `OSP_API_SECCOMP=/opt/opaltakt/seccomp-chromium.json`
   and `OSP_CHROMIUM_SANDBOX=on`, make sure `sysctl user.max_user_namespaces`
   is not 0 on the host, and deploy. `deploy.sh` renders a test PDF with the
   sandbox on and fails loudly if it cannot.

A cleaner long-term answer than either is a separate renderer container that
holds no secrets and has no network — out of scope for this increment.

## 9. Local verification stack

Runs the same images and the same compose file on a laptop: plain HTTP on
`http://127.0.0.1:18480`, no domain, no ACME, no sign-in, and its **own**
PostgreSQL container on throwaway named volumes (it never talks to any other
database).

```bash
cp deploy/env.local.example /tmp/opaltakt-local.env
export OSP_ENV_FILE=/tmp/opaltakt-local.env OSP_HOST_ENV=/nonexistent \
       OSP_COMPOSE_PROJECT=opaltakt_local \
       OSP_COMPOSE_FILES="$PWD/deploy/compose.yaml:$PWD/deploy/compose.local.yaml"

deploy/bin/compose.sh up -d --build
curl -si http://127.0.0.1:18480/api/version          # through Caddy, all headers present
deploy/bin/backup.sh --local /tmp/opaltakt-backups   # prints the file
deploy/bin/restore.sh /tmp/opaltakt-backups/<file>.dump --yes --no-safety-dump
deploy/bin/compose.sh down -v                        # removes containers AND volumes
```

`OSP_LOCAL_PORT` changes the port. HSTS is sent here as well (browsers ignore
it over plain HTTP).

## 10. Troubleshooting

| Symptom | Look at |
| --- | --- |
| `deploy.sh`: “api did not become healthy” | `compose.sh logs api` — in production mode the API refuses to boot unless `OSP_AUTH=entra`, `OSP_PUBLIC_URL` is `https://…` and `OSP_TRUST_PROXY ≥ 1`; it names what is missing |
| Certificate is not issued | DNS must point at the machine, ports 80/443 open; `compose.sh logs web` |
| Every request is rate-limited or logged with the proxy's address | `OSP_TRUST_PROXY` must be `1` (exactly one hop: Caddy) |
| PDF export fails | `compose.sh exec api node /app/deploy/pdf-smoke.mjs` |
| postgres: “permission denied” on its data directory | `$OSP_DATA_DIR/postgres` must belong to `70:70`, mode 0700 (`deploy.sh` sets it) |
| Changed `OSP_DB_PASSWORD` in SSM, API cannot connect | the role still has the old password — §7 |
| “env file not readable” | scripts must run as root; `render-env.sh` creates the file |
