#!/usr/bin/env bash
#
# deploy/bin/lib.sh — shared by the scripts in this directory (sourced, never run).
#
# Configuration is looked up, in this order, in:
#   1. the environment of the calling shell,
#   2. the host file   $OSP_HOST_ENV  (default /etc/opaltakt/host.env) — a few
#      non-secret bootstrap values written when the machine is provisioned
#      (OSP_SSM_PREFIX, AWS_REGION, optionally OSP_ENV_FILE),
#   3. the rendered env file $OSP_ENV_FILE (default /etc/opaltakt/opaltakt.env)
#      — everything else, secrets included (render-env.sh writes it).
#
# Both files are parsed as plain KEY=VALUE text; they are never `source`d, so a
# value can never be executed. Nothing in here prints a value.

# shellcheck shell=bash

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OSP_HOST_ENV="${OSP_HOST_ENV:-/etc/opaltakt/host.env}"

say()  { printf '%s\n' "$*" >&2; }
step() { printf '\n==> %s\n' "$*" >&2; }
die()  { printf '\nERROR: %s\n\n' "$*" >&2; exit 1; }

need() {
  local tool
  for tool in "$@"; do
    command -v "$tool" >/dev/null 2>&1 || die "required tool not found on PATH: $tool"
  done
}

# env_get <file> <KEY> — print the value of KEY from a KEY=VALUE file (last
# assignment wins); exit status 1 when the key is absent. Understands the three
# forms the files use: KEY=value, KEY='value', KEY="value".
env_get() {
  local file="$1" key="$2" line value found=1
  [[ -r "$file" ]] || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" == "$key="* ]] || continue
    value="${line#*=}"
    if [[ ${#value} -ge 2 && "$value" == \'*\' ]]; then
      value="${value:1:${#value}-2}"
    elif [[ ${#value} -ge 2 && "$value" == \"*\" ]]; then
      value="${value:1:${#value}-2}"
    fi
    found=0
  done <"$file"
  [[ $found -eq 0 ]] || return 1
  printf '%s' "$value"
}

# cfg <KEY> [default] — resolve a setting (see the lookup order above).
cfg() {
  local key="$1" default="${2-}" value
  if [[ -n "${!key:-}" ]]; then
    printf '%s' "${!key}"
  elif value="$(env_get "$OSP_HOST_ENV" "$key")" && [[ -n "$value" ]]; then
    printf '%s' "$value"
  elif [[ "$key" != OSP_ENV_FILE ]] && value="$(env_get "$(env_file)" "$key")" && [[ -n "$value" ]]; then
    printf '%s' "$value"
  else
    printf '%s' "$default"
  fi
}

# cfg_required <KEY> — like cfg, but a missing value is fatal.
cfg_required() {
  local value
  value="$(cfg "$1")"
  [[ -n "$value" ]] || die "$1 is not set (looked in the environment, $OSP_HOST_ENV and $(env_file))."
  printf '%s' "$value"
}

env_file() {
  local value
  if [[ -n "${OSP_ENV_FILE:-}" ]]; then
    printf '%s' "$OSP_ENV_FILE"
  elif value="$(env_get "$OSP_HOST_ENV" OSP_ENV_FILE)" && [[ -n "$value" ]]; then
    printf '%s' "$value"
  else
    printf '%s' /etc/opaltakt/opaltakt.env
  fi
}

# compose <args…> — the ONE way the stack is addressed: fixed project name,
# every ${VARIABLE} in compose.yaml interpolated from the rendered env file.
# OSP_COMPOSE_FILES (colon-separated) defaults to deploy/compose.yaml.
compose() {
  local file files=() args=()
  file="$(env_file)"
  [[ -r "$file" ]] || die "env file not readable: $file (run render-env.sh first, as root)."
  IFS=: read -r -a files <<<"${OSP_COMPOSE_FILES:-$DEPLOY_DIR/compose.yaml}"
  for f in "${files[@]}"; do args+=(-f "$f"); done
  OSP_ENV_FILE="$file" docker compose \
    --project-name "${OSP_COMPOSE_PROJECT:-opaltakt}" \
    --env-file "$file" "${args[@]}" "$@"
}

# Region for the AWS CLI, when the host file names one (EC2 has no default).
aws_region_env() {
  local region
  region="$(cfg AWS_REGION "$(cfg AWS_DEFAULT_REGION)")"
  if [[ -n "$region" ]]; then
    export AWS_REGION="$region" AWS_DEFAULT_REGION="$region"
  fi
}

# service_running <service> — is the compose service's container up?
service_running() {
  [[ -n "$(compose ps --status running --quiet "$1" 2>/dev/null)" ]]
}

# wait_healthy <service> <timeout-seconds>
wait_healthy() {
  local service="$1" timeout="$2" waited=0 cid status
  while (( waited < timeout )); do
    cid="$(compose ps --quiet "$service" 2>/dev/null | head -n1)"
    if [[ -n "$cid" ]]; then
      status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || true)"
      [[ "$status" == healthy ]] && return 0
    fi
    sleep 3
    waited=$(( waited + 3 ))
  done
  return 1
}

# Filename-safe token.
slug() { printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_'; }
