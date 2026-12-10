#!/usr/bin/env bash
#
# deploy/bin/compose.sh — `docker compose` for the OpalTakt stack, with the
# project name, compose file and env file every other script here uses.
#
#   deploy/bin/compose.sh ps
#   deploy/bin/compose.sh logs -f api
#   deploy/bin/compose.sh up -d --remove-orphans     (what the systemd unit runs)
#
set -euo pipefail
# shellcheck source=deploy/bin/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need docker
compose "$@"
