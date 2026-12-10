#!/usr/bin/env bash
#
# deploy/bin/restore.sh — restore a backup.sh dump into the application database.
#
#   deploy/bin/restore.sh db/20261201T020000Z-0.41.0.dump --yes     (S3 key)
#   deploy/bin/restore.sh s3://bucket/db/….dump --yes               (S3 URL)
#   deploy/bin/restore.sh /var/tmp/20261201T020000Z-0.41.0.dump --yes (local file)
#
# DESTRUCTIVE: the application database ends up exactly as it was when the dump
# was taken. What happens, in order:
#
#   1. the dump is fetched (if it is an S3 key) and proven readable;
#   2. a safety dump of the CURRENT database is written next to the data
#      ($OSP_DATA_DIR/pre-restore/, skip with --no-safety-dump);
#   3. `api` is stopped;
#   4. in ONE transaction, as the application role: everything that role owns
#      is dropped, then the dump is restored (`pg_restore --clean --if-exists
#      --no-owner`). Dropping first matters for a rollback: a table created by
#      a newer migration is not in the old dump, and would otherwise survive
#      and collide when that migration runs again. Any error rolls the whole
#      transaction back, leaving the database untouched;
#   5. `api` is started again (also after a failed restore) and waited for.
#
set -euo pipefail
# shellcheck source=deploy/bin/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

usage() {
  cat <<'USAGE'
Usage: deploy/bin/restore.sh <s3 key | s3://bucket/key | local file> --yes [--no-safety-dump]

  --yes              REQUIRED. Confirms that the application database is replaced.
  --no-safety-dump   Do not dump the current database first.
  -h, --help         This text.
USAGE
}

SOURCE=""
ASSUME_YES=0
SAFETY=1
while [[ $# -gt 0 ]]; do
  case "$1" in
    --yes)            ASSUME_YES=1; shift ;;
    --no-safety-dump) SAFETY=0; shift ;;
    -h|--help)        usage; exit 0 ;;
    -*)               die "unknown option \"$1\". Try --help." ;;
    *)                [[ -z "$SOURCE" ]] || die "only one dump can be restored at a time."; SOURCE="$1"; shift ;;
  esac
done
[[ -n "$SOURCE" ]] || { usage >&2; exit 2; }
[[ $ASSUME_YES -eq 1 ]] || die "refusing to replace the application database without --yes."

need docker
DB_USER="$(cfg OSP_DB_USER opaltakt)"
DB_NAME="$(cfg OSP_DB_NAME opaltakt)"
service_running postgres || die "the postgres service is not running."

umask 077
SPOOL=""
cleanup() { [[ -z "$SPOOL" ]] || rm -rf "$SPOOL"; }
trap cleanup EXIT

if [[ -f "$SOURCE" ]]; then
  DUMP="$SOURCE"
  step "restoring from local file $DUMP"
else
  need aws
  aws_region_env
  if [[ "$SOURCE" == s3://* ]]; then
    URL="$SOURCE"
  else
    URL="s3://$(cfg_required OSP_BACKUP_BUCKET)/${SOURCE#/}"
  fi
  SPOOL_PARENT="$(cfg OSP_BACKUP_TMP "$(cfg_required OSP_DATA_DIR)/tmp")"
  mkdir -p "$SPOOL_PARENT"
  SPOOL="$(mktemp -d "$SPOOL_PARENT/restore.XXXXXX")"
  DUMP="$SPOOL/restore.dump"
  step "fetching $URL"
  aws s3 cp "$URL" "$DUMP" --only-show-errors || die "cannot download $URL"
fi

step "verifying the dump"
TABLES="$(compose exec -T postgres pg_restore --list <"$DUMP" | grep -c 'TABLE DATA' || true)"
[[ "$TABLES" -gt 0 ]] || die "that file is not a readable pg_dump custom-format dump with table data."
say "    $TABLES tables with data"

if [[ $SAFETY -eq 1 ]]; then
  step "safety dump of the current database"
  SAFETY_DIR="$(cfg_required OSP_DATA_DIR)/pre-restore"
  SAFETY_FILE="$("$DEPLOY_DIR/bin/backup.sh" --local "$SAFETY_DIR" --label pre-restore)" \
    || die "the safety dump failed — nothing was changed. (--no-safety-dump skips it.)"
  say "    $SAFETY_FILE"
fi

API_WAS_RUNNING=0
service_running api && API_WAS_RUNNING=1
start_api() {
  if [[ $API_WAS_RUNNING -eq 1 ]]; then
    step "starting api"
    compose start api >&2 || say "WARNING: could not start api — start it with: deploy/bin/compose.sh start api"
  fi
}

if [[ $API_WAS_RUNNING -eq 1 ]]; then
  step "stopping api"
  compose stop api >&2
fi

step "restoring into database \"$DB_NAME\" (single transaction)"
# pg_restore turns the dump into SQL; psql applies it after `DROP OWNED`, all
# inside one transaction (-1) that any error aborts (ON_ERROR_STOP).
RESTORE='set -eu; set -o pipefail
pg_restore --clean --if-exists --no-owner --no-privileges -f - \
  | psql --no-psqlrc --quiet -v ON_ERROR_STOP=1 -1 --username "$1" --dbname "$2" \
      -c "DROP OWNED BY CURRENT_USER CASCADE" -f - >/dev/null'
if ! compose exec -T postgres sh -c "$RESTORE" restore "$DB_USER" "$DB_NAME" <"$DUMP"; then
  say ""
  say "The restore FAILED and was rolled back: the database is unchanged."
  start_api
  exit 1
fi

start_api
if [[ $API_WAS_RUNNING -eq 1 ]]; then
  wait_healthy api 180 || die "the restore succeeded but api did not become healthy — see: deploy/bin/compose.sh logs api"
fi
say ""
say "restore OK"
