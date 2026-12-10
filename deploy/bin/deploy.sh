#!/usr/bin/env bash
#
# deploy/bin/deploy.sh — release a version onto this machine (run as root).
#
#   deploy/bin/deploy.sh 0.41.0
#
#   1. backup.sh                    (skipped automatically on a first install,
#                                    when there is no running database yet)
#   2. render-env.sh --version <v>  (secrets and settings from SSM)
#   3. data directories, registry login, `docker compose pull`
#   4. `docker compose up -d`       (migrations run when api boots)
#   5. wait until api is healthy; check that Chromium can still render a PDF
#   6. print the running version
#
# Rolling back is the same command with the previous version — plus restore.sh
# with the backup from step 1 when the newer version had migrated the schema.
#
set -euo pipefail
# shellcheck source=deploy/bin/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

usage() {
  cat <<'USAGE'
Usage: deploy/bin/deploy.sh <version> [--skip-backup] [--skip-render] [--no-pull] [--no-prune]

  <version>       Image tag to run, e.g. 0.41.0.
  --skip-backup   Do not take a backup first (never needed on a first install).
  --skip-render   Keep the existing env file (only its OSP_VERSION is expected
                  to match <version> already).
  --no-pull       Use images already present on this machine.
  --no-prune      Keep unused old images.
  -h, --help      This text.
USAGE
}

VERSION=""
BACKUP=1; RENDER=1; PULL=1; PRUNE=1
while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-backup) BACKUP=0; shift ;;
    --skip-render) RENDER=0; shift ;;
    --no-pull)     PULL=0; shift ;;
    --no-prune)    PRUNE=0; shift ;;
    -h|--help)     usage; exit 0 ;;
    -*)            die "unknown option \"$1\". Try --help." ;;
    *)             [[ -z "$VERSION" ]] || die "exactly one version, please."; VERSION="$1"; shift ;;
  esac
done
[[ -n "$VERSION" ]] || { usage >&2; exit 2; }
[[ "$VERSION" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || die "\"$VERSION\" is not a valid image tag."

need docker
BIN="$DEPLOY_DIR/bin"

# 1 ── backup of what is running now ─────────────────────────────────────────
if [[ $BACKUP -eq 1 ]]; then
  if [[ -r "$(env_file)" ]] && service_running postgres; then
    step "backup before the release"
    BACKUP_KEY="$("$BIN/backup.sh" --label "pre-$VERSION")" || die "the backup failed — nothing was deployed."
    say "    $BACKUP_KEY"
  else
    step "no running database yet (first install) — nothing to back up"
  fi
fi

# 2 ── env file ──────────────────────────────────────────────────────────────
if [[ $RENDER -eq 1 ]]; then
  "$BIN/render-env.sh" --version "$VERSION"
fi
[[ "$(cfg OSP_VERSION)" == "$VERSION" ]] \
  || die "the env file says OSP_VERSION=$(cfg OSP_VERSION), not $VERSION (re-run without --skip-render)."

# 3 ── data directories, registry, images ────────────────────────────────────
DATA_DIR="$(cfg_required OSP_DATA_DIR)"
step "data directories under $DATA_DIR"
# Owners are the fixed uids the containers run as: 70 = postgres (alpine),
# 10001 = the API's runtime user.
install -d -m 0755 "$DATA_DIR"
install -d -m 0700 -o 70 -g 70 "$DATA_DIR/postgres"
install -d -m 0750 -o 10001 -g 10001 "$DATA_DIR/exports"
install -d -m 0700 "$DATA_DIR/tmp" "$DATA_DIR/pre-restore"

REGISTRY="$(cfg_required OSP_IMAGE_REGISTRY)"
if [[ $PULL -eq 1 ]]; then
  if [[ "$REGISTRY" =~ ^[0-9]+\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com ]]; then
    need aws
    step "registry login"
    # The token goes from one process to the other on a pipe; it is never shown.
    aws ecr get-login-password --region "${BASH_REMATCH[1]}" \
      | docker login --username AWS --password-stdin "${REGISTRY%%/*}" >/dev/null \
      || die "cannot log in to the image registry."
  fi
  step "pulling images for $VERSION"
  compose pull --quiet web api
  compose pull --quiet --ignore-pull-failures postgres || true
fi

# 4 ── start / replace ───────────────────────────────────────────────────────
step "starting the stack"
compose up -d --remove-orphans --no-build

# 5 ── health ────────────────────────────────────────────────────────────────
step "waiting for api to become healthy"
if ! wait_healthy api 240; then
  compose ps >&2 || true
  compose logs --tail 40 api >&2 || true
  die "api did not become healthy. The previous version is: deploy.sh <previous version> (see README, Rollback)."
fi

step "checking the PDF renderer"
compose exec -T api node /app/deploy/pdf-smoke.mjs >&2 \
  || die "the stack is UP, but headless Chromium cannot render a PDF in the api container (README, Chromium sandbox)."

# 6 ── what is running ───────────────────────────────────────────────────────
step "running version"
# Asked from inside the container: /api/version of the process actually serving.
compose exec -T api node -e '
  fetch("http://127.0.0.1:" + process.env.PORT + "/api/version")
    .then(async (r) => { if (!r.ok) throw new Error("HTTP " + r.status); console.log(JSON.stringify(await r.json())); })
    .catch((e) => { console.log("unavailable (" + e.message + ")"); });
'
compose ps --format 'table {{.Service}}\t{{.Image}}\t{{.Status}}' >&2

if [[ $PRUNE -eq 1 ]]; then
  # A 20 GB root disk does not hold many ~1 GB images. Only images no container
  # uses are removed; older versions can always be pulled again for a rollback.
  docker image prune --all --force --filter "until=336h" >/dev/null || true
fi
say ""
say "deployed $VERSION"
