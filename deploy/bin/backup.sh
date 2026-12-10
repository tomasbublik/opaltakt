#!/usr/bin/env bash
#
# deploy/bin/backup.sh — back up the application database of the running stack.
#
#   deploy/bin/backup.sh                    -> s3://$OSP_BACKUP_BUCKET/db/<UTC>-<version>.dump
#   deploy/bin/backup.sh --local /some/dir  -> /some/dir/<UTC>-<version>.dump   (no AWS at all)
#
# `pg_dump -Fc` runs inside the postgres container and is streamed out of it.
# The dump is spooled to a private temporary file on the host first, proven
# readable with `pg_restore --list`, and only then uploaded (server-side
# encrypted) — so a dump that died half-way can never become an object that
# looks like a backup. The upload is confirmed by comparing the object's size.
#
# Exit status is non-zero on ANY failure; the only thing written to stdout is
# the object key (or the local path) of the finished backup.
#
set -euo pipefail
# shellcheck source=deploy/bin/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

usage() {
  cat <<'USAGE'
Usage: deploy/bin/backup.sh [--local <dir>] [--label <text>]

  --local <dir>   Write the dump into <dir> instead of S3 (no AWS call is made).
  --label <text>  Extra token in the name, e.g. --label pre-restore.
  -h, --help      This text.

Settings (environment, /etc/opaltakt/host.env or the rendered env file):
  OSP_BACKUP_BUCKET       S3 bucket (required unless --local)
  OSP_BACKUP_SSE          AES256 (default) or aws:kms
  OSP_BACKUP_KMS_KEY_ID   KMS key for aws:kms (optional)
  OSP_BACKUP_TMP          spool directory (default: $OSP_DATA_DIR/tmp)
USAGE
}

LOCAL_DIR=""
LABEL=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --local)   LOCAL_DIR="${2:-}"; [[ -n "$LOCAL_DIR" ]] || die "--local needs a directory."; shift 2 ;;
    --label)   LABEL="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *)         die "unknown argument \"$1\". Try --help." ;;
  esac
done

need docker
DB_USER="$(cfg OSP_DB_USER opaltakt)"
DB_NAME="$(cfg OSP_DB_NAME opaltakt)"
VERSION="$(slug "$(cfg OSP_VERSION unknown)")"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
NAME="${STAMP}-${VERSION}"
[[ -n "$LABEL" ]] && NAME="${NAME}-$(slug "$LABEL")"
NAME="${NAME}.dump"

if [[ -z "$LOCAL_DIR" ]]; then
  need aws
  aws_region_env
  BUCKET="$(cfg_required OSP_BACKUP_BUCKET)"
  SSE="$(cfg OSP_BACKUP_SSE AES256)"
  KMS_KEY="$(cfg OSP_BACKUP_KMS_KEY_ID)"
  case "$SSE" in AES256|aws:kms) ;; *) die "OSP_BACKUP_SSE must be AES256 or aws:kms." ;; esac
fi

service_running postgres || die "the postgres service is not running — nothing to back up."

umask 077
SPOOL_PARENT="$(cfg OSP_BACKUP_TMP)"
if [[ -z "$SPOOL_PARENT" ]]; then
  if [[ -n "$LOCAL_DIR" ]]; then
    SPOOL_PARENT="$LOCAL_DIR"
  else
    SPOOL_PARENT="$(cfg_required OSP_DATA_DIR)/tmp"
  fi
fi
mkdir -p "$SPOOL_PARENT"
SPOOL="$(mktemp -d "$SPOOL_PARENT/backup.XXXXXX")"
trap 'rm -rf "$SPOOL"' EXIT
DUMP="$SPOOL/$NAME"

step "pg_dump -Fc of database \"$DB_NAME\""
# --no-owner / --no-privileges: the dump restores under whatever role owns the
# target database, instead of demanding the source's role names.
compose exec -T postgres \
  pg_dump --username "$DB_USER" --dbname "$DB_NAME" \
    --format=custom --compress=9 --no-owner --no-privileges >"$DUMP" \
  || die "pg_dump failed — no backup was written."
[[ -s "$DUMP" ]] || die "pg_dump produced an empty file — no backup was written."

step "verifying the dump"
# A dump pg_restore cannot even list is not a backup. Find out now.
compose exec -T postgres pg_restore --list <"$DUMP" >"$SPOOL/toc" \
  || die "pg_restore cannot read the dump — no backup was written."
TABLES="$(grep -c 'TABLE DATA' "$SPOOL/toc" || true)"
SIZE="$(wc -c <"$DUMP" | tr -d ' ')"
say "    $SIZE bytes, $TABLES tables with data"

if [[ -n "$LOCAL_DIR" ]]; then
  mkdir -p "$LOCAL_DIR"
  mv "$DUMP" "$LOCAL_DIR/$NAME"
  say "    backup OK (local)"
  printf '%s\n' "$LOCAL_DIR/$NAME"
  exit 0
fi

KEY="db/$NAME"
step "uploading to s3://$BUCKET/$KEY (SSE $SSE)"
SSE_ARGS=(--sse "$SSE")
[[ "$SSE" == aws:kms && -n "$KMS_KEY" ]] && SSE_ARGS+=(--sse-kms-key-id "$KMS_KEY")
aws s3 cp "$DUMP" "s3://$BUCKET/$KEY" "${SSE_ARGS[@]}" --only-show-errors \
  || die "upload to s3://$BUCKET/$KEY failed."

REMOTE_SIZE="$(aws s3api head-object --bucket "$BUCKET" --key "$KEY" --query ContentLength --output text)" \
  || die "uploaded, but the object cannot be read back: s3://$BUCKET/$KEY"
[[ "$REMOTE_SIZE" == "$SIZE" ]] \
  || die "size mismatch after upload (local $SIZE, S3 $REMOTE_SIZE): s3://$BUCKET/$KEY is NOT a valid backup."

say "    backup OK"
printf '%s\n' "$KEY"
