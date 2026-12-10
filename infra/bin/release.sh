#!/usr/bin/env bash
#
# infra/bin/release.sh — roll the running instance to an image version.
#
# Sends ONE SSM Run Command (AWS-RunShellScript) to the stack's instance:
#
#     opaltakt-sync  &&  opaltakt-run deploy.sh <version>
#
# i.e. refresh the deploy files Pulumi uploaded, then run /opt/opaltakt/bin/deploy.sh
# (backup, render env, pull, up, wait for health), and waits for the result.
# No SSH, no inbound port: the only channel is SSM.
#
# Everything is taken from the environment, falling back to the selected stack's outputs:
#
#   OSP_VERSION          image tag to run            (default: stack output `appVersion`)
#   OSP_INSTANCE_ID      target instance             (default: stack output `instanceId`)
#   AWS_REGION           region of the instance      (default: stack output `region`)
#   PULUMI_STACK         stack to read outputs from  (default: the currently selected stack)
#   OSP_RELEASE_TIMEOUT  seconds to wait             (default: 1800)
#
# The usual release is therefore just:
#
#   pulumi up            # with opaltakt:appVersion set — updates SSM + the deploy files
#   bin/release.sh
#
# Rollback: the same, with the previous version.
#
set -euo pipefail

INFRA_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
die() { printf 'release: %s\n' "$*" >&2; exit 1; }

command -v aws >/dev/null 2>&1 || die "the AWS CLI is required"

stack_output() {
  command -v pulumi >/dev/null 2>&1 || die "set $2 or install pulumi to read the stack output '$1'"
  local args=(stack output "$1" --cwd "$INFRA_DIR")
  [[ -n "${PULUMI_STACK:-}" ]] && args+=(--stack "$PULUMI_STACK")
  pulumi "${args[@]}" 2>/dev/null || die "cannot read stack output '$1' — select a stack or set $2"
}

VERSION="${OSP_VERSION:-$(stack_output appVersion OSP_VERSION)}"
INSTANCE_ID="${OSP_INSTANCE_ID:-$(stack_output instanceId OSP_INSTANCE_ID)}"
REGION="${AWS_REGION:-$(stack_output region AWS_REGION)}"
TIMEOUT="${OSP_RELEASE_TIMEOUT:-1800}"

# These values are embedded in a remote shell command: accept inert characters only.
[[ "$VERSION" =~ ^[0-9A-Za-z][0-9A-Za-z._-]{0,127}$ ]] || die "invalid version '$VERSION'"
[[ "$VERSION" != "unreleased" ]] || die "opaltakt:appVersion is not set — nothing to release"
[[ "$INSTANCE_ID" =~ ^i-[0-9a-f]{8,32}$ ]] || die "invalid instance id '$INSTANCE_ID'"
[[ "$REGION" =~ ^[a-z0-9-]{1,32}$ ]] || die "invalid region '$REGION'"
[[ "$TIMEOUT" =~ ^[0-9]{2,5}$ ]] || die "invalid OSP_RELEASE_TIMEOUT '$TIMEOUT'"

REMOTE="/usr/local/sbin/opaltakt-sync && /usr/local/sbin/opaltakt-run deploy.sh ${VERSION}"
PARAMETERS="$(printf '{"commands":["%s"],"executionTimeout":["%s"]}' "$REMOTE" "$TIMEOUT")"

printf 'release: deploying version %s to %s (%s)\n' "$VERSION" "$INSTANCE_ID" "$REGION" >&2
COMMAND_ID="$(
  aws ssm send-command \
    --region "$REGION" \
    --document-name AWS-RunShellScript \
    --instance-ids "$INSTANCE_ID" \
    --comment "opaltakt release ${VERSION}" \
    --timeout-seconds 600 \
    --parameters "$PARAMETERS" \
    --query Command.CommandId --output text
)"
printf 'release: command %s sent, waiting (up to %ss)…\n' "$COMMAND_ID" "$TIMEOUT" >&2

invocation() {
  aws ssm get-command-invocation --region "$REGION" --command-id "$COMMAND_ID" \
    --instance-id "$INSTANCE_ID" --query "$1" --output text 2>/dev/null || true
}

STATUS=Pending
DEADLINE=$((SECONDS + TIMEOUT + 660))
while ((SECONDS < DEADLINE)); do
  sleep 5
  STATUS="$(invocation Status)"
  case "$STATUS" in
    Success | Failed | Cancelled | TimedOut) break ;;
    *) ;; # Pending, InProgress, Delayed, Cancelling, or not registered yet
  esac
done

printf '\n----- remote stdout -----\n' >&2
invocation StandardOutputContent
printf '\n----- remote stderr -----\n' >&2
invocation StandardErrorContent >&2

if [[ "$STATUS" == Success ]]; then
  printf '\nrelease: version %s is running.\n' "$VERSION" >&2
  exit 0
fi
printf '\nrelease: FAILED (status: %s, exit code: %s). The previous containers keep running unless deploy.sh already replaced them.\n' \
  "${STATUS:-unknown}" "$(invocation ResponseCode)" >&2
exit 1
