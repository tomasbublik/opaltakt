#!/usr/bin/env bash
#
# deploy/bin/render-env.sh — write the stack's env file from SSM Parameter Store.
#
#   deploy/bin/render-env.sh                      # every parameter under $OSP_SSM_PREFIX
#   deploy/bin/render-env.sh --version 0.41.0     # …and pin the image tag to run
#
# Every parameter under $OSP_SSM_PREFIX (e.g. /opaltakt/prod/) is read with
# decryption; the last path segment is the variable name (/opaltakt/prod/OSP_AUTH
# -> OSP_AUTH). The result is written atomically, mode 0600, to $OSP_ENV_FILE
# (default /etc/opaltakt/opaltakt.env).
#
# Two values are derived rather than stored:
#   OSP_VERSION    --version, else the SSM parameter, else what the previous
#                  env file said (so re-rendering never changes the running tag)
#   DATABASE_URL   built from OSP_DB_USER / OSP_DB_PASSWORD / OSP_DB_NAME
#                  (percent-encoded) unless SSM provides one
#
# No value is ever printed — only variable NAMES.
#
set -euo pipefail
# shellcheck source=deploy/bin/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

usage() {
  cat <<'USAGE'
Usage: deploy/bin/render-env.sh [--version <tag>] [--from-json <file>]

  --version <tag>     Image tag to run (written as OSP_VERSION).
  --from-json <file>  Read a saved `aws ssm get-parameters-by-path --output json`
                      document instead of calling AWS (tests, drills).
  -h, --help          This text.

Settings (environment or /etc/opaltakt/host.env):
  OSP_SSM_PREFIX   parameter path, e.g. /opaltakt/prod      (required)
  OSP_ENV_FILE     output file (default /etc/opaltakt/opaltakt.env)
  AWS_REGION       region of the parameters
USAGE
}

VERSION=""
FROM_JSON=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)   VERSION="${2:-}"; [[ -n "$VERSION" ]] || die "--version needs a tag."; shift 2 ;;
    --from-json) FROM_JSON="${2:-}"; [[ -r "$FROM_JSON" ]] || die "--from-json: file not readable."; shift 2 ;;
    -h|--help)   usage; exit 0 ;;
    *)           die "unknown argument \"$1\". Try --help." ;;
  esac
done

need python3
OUT="$(env_file)"
PREVIOUS_VERSION="$(env_get "$OUT" OSP_VERSION 2>/dev/null || true)"

# The formatter: JSON on stdin -> env file. Values are single-quoted, which
# Docker Compose reads literally (no $-interpolation, no escapes); a value that
# cannot be represented that way is refused by NAME.
read -r -d '' FORMATTER <<'PY' || true
import json, os, re, sys, tempfile
from urllib.parse import quote

out, cli_version, previous_version = sys.argv[1], sys.argv[2], sys.argv[3]

def fail(message):
    sys.stderr.write("\nERROR: " + message + "\n\n")
    sys.exit(1)

try:
    params = json.load(sys.stdin).get("Parameters", [])
except Exception:
    fail("the parameter document is not valid JSON")

env = {}
for p in params:
    key = p["Name"].rstrip("/").rsplit("/", 1)[-1]
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
        fail("parameter name is not a valid variable name: " + p["Name"])
    if key in env:
        fail("two parameters map to the same variable: " + key)
    value = p["Value"]
    if any(c in value for c in "\n\r\0'"):
        fail("the value of " + key + " contains a newline or a single quote, which the env file cannot carry")
    env[key] = value

if not env:
    fail("no parameters found under the prefix")

version = cli_version or env.get("OSP_VERSION") or previous_version
if version:
    env["OSP_VERSION"] = version

if "DATABASE_URL" not in env and env.get("OSP_DB_PASSWORD"):
    env["DATABASE_URL"] = "postgres://%s:%s@postgres:5432/%s" % (
        quote(env.get("OSP_DB_USER", "opaltakt"), safe=""),
        quote(env["OSP_DB_PASSWORD"], safe=""),
        quote(env.get("OSP_DB_NAME", "opaltakt"), safe=""),
    )

required = ["OSP_VERSION", "OSP_IMAGE_REGISTRY", "OSP_DOMAIN", "OSP_ACME_EMAIL", "OSP_DATA_DIR",
            "POSTGRES_PASSWORD", "OSP_DB_PASSWORD", "DATABASE_URL", "OSP_AUTH"]
missing = [k for k in required if not env.get(k)]
if missing:
    fail("missing required settings: " + ", ".join(missing))

directory = os.path.dirname(os.path.abspath(out))
os.makedirs(directory, mode=0o700, exist_ok=True)
fd, tmp = tempfile.mkstemp(prefix=".opaltakt-env.", dir=directory)   # created 0600
try:
    with os.fdopen(fd, "w") as f:
        f.write("# Rendered by deploy/bin/render-env.sh - do not edit; change the SSM parameter and re-render.\n")
        for key in sorted(env):
            f.write("%s='%s'\n" % (key, env[key]))
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o600)
    os.replace(tmp, out)
except BaseException:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise

sys.stderr.write("    %d variables written to %s (mode 0600): %s\n" % (len(env), out, " ".join(sorted(env))))
PY

umask 077
if [[ -n "$FROM_JSON" ]]; then
  step "rendering $OUT from $FROM_JSON"
  python3 -c "$FORMATTER" "$OUT" "$VERSION" "$PREVIOUS_VERSION" <"$FROM_JSON"
else
  need aws
  aws_region_env
  PREFIX="$(cfg_required OSP_SSM_PREFIX)"
  [[ "$PREFIX" == /* ]] || die "OSP_SSM_PREFIX must be an absolute parameter path (e.g. /opaltakt/prod)."
  step "rendering $OUT from SSM $PREFIX"
  # The CLI paginates by itself. The document goes straight down the pipe —
  # it is never written to disk or echoed.
  aws ssm get-parameters-by-path --path "$PREFIX" --recursive --with-decryption --output json \
    | python3 -c "$FORMATTER" "$OUT" "$VERSION" "$PREVIOUS_VERSION"
fi
