#!/bin/bash
# OpalTakt host bootstrap — runs as root on the EC2 instance.
#
# Delivered from s3://<bucket>/host/ (uploaded by Pulumi); the instance's user data only
# downloads that prefix and executes this file. It runs on EVERY boot and whenever
# `opaltakt-sync` sees the host/ tree change, so every step must be idempotent.
#
# Contains no secret and reads none: stack-specific, non-secret values come from the
# generated `host.env` sitting next to this script. Secrets are only ever materialised by
# /opt/opaltakt/bin/render-env.sh (SSM Parameter Store -> ${OSP_ENV_FILE}, mode 0600).
set -euo pipefail
umask 022

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOG_DIR=/var/log/opaltakt
mkdir -p "$LOG_DIR"
chmod 0750 "$LOG_DIR"

if [[ $EUID -ne 0 ]]; then
  echo "bootstrap.sh must run as root" >&2
  exit 1
fi

# One bootstrap/sync at a time (boot-time user data races opaltakt.service's pre-start).
if [[ "${OPALTAKT_LOCK_HELD:-}" != "1" ]]; then
  exec 9>/run/opaltakt.lock
  flock -w 900 9
  export OPALTAKT_LOCK_HELD=1
fi

exec > >(tee -a "$LOG_DIR/bootstrap.log") 2>&1
log() { echo "[bootstrap $(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }
log "start (host tree: $HERE)"

# shellcheck disable=SC1091
set -a
. "$HERE/host.env"
set +a

: "${AWS_REGION:?}" "${OSP_BACKUP_BUCKET:?}" "${OSP_SSM_PREFIX:?}" "${OSP_ENV_FILE:?}"
: "${OSP_DATA_DIR:?}" "${OSP_DATA_VOLUME_ID:?}"
: "${OSP_COMPOSE_VERSION:?}" "${OSP_COMPOSE_SHA256_AARCH64:?}" "${OSP_COMPOSE_SHA256_X86_64:?}"
OSP_SWAP_GB="${OSP_SWAP_GB:-0}"
OSP_LOG_GROUP="${OSP_LOG_GROUP:-}"

install -d -m 0755 /etc/opaltakt /opt/opaltakt
install -m 0644 "$HERE/host.env" /etc/opaltakt/host.env

# ── 1. Packages ──────────────────────────────────────────────────────────────────────
# AL2023 pins repositories to the AMI's release ("versioned repositories"), so by default
# an instance never sees newer packages. Tracking `latest` is what lets dnf-automatic
# deliver security updates.
install -d -m 0755 /etc/dnf/vars
echo latest > /etc/dnf/vars/releasever

need_pkgs=()
for p in docker dnf-automatic logrotate; do
  rpm -q "$p" >/dev/null 2>&1 || need_pkgs+=("$p")
done
if [[ -n "$OSP_LOG_GROUP" ]]; then
  rpm -q amazon-cloudwatch-agent >/dev/null 2>&1 || need_pkgs+=(amazon-cloudwatch-agent)
fi
if ((${#need_pkgs[@]})); then
  log "installing: ${need_pkgs[*]}"
  for attempt in 1 2 3 4 5; do
    dnf install -y "${need_pkgs[@]}" && break
    [[ $attempt -eq 5 ]] && { log "dnf install failed"; exit 1; }
    sleep 15
  done
fi

# ── 2. Docker Compose plugin ─────────────────────────────────────────────────────────
# Prefer a distro package when the repositories carry one; otherwise install the pinned
# upstream release binary and verify it against the SHA-256 pinned in the Pulumi program
# (so a tampered download is refused rather than executed as root).
install_compose() {
  if docker compose version >/dev/null 2>&1; then
    return 0
  fi
  if dnf install -y docker-compose-plugin >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    log "compose plugin installed from the distro repository"
    return 0
  fi
  local arch sum url tmp
  case "$(uname -m)" in
    aarch64) arch=aarch64; sum="$OSP_COMPOSE_SHA256_AARCH64" ;;
    x86_64) arch=x86_64; sum="$OSP_COMPOSE_SHA256_X86_64" ;;
    *) log "unsupported architecture $(uname -m)"; return 1 ;;
  esac
  url="https://github.com/docker/compose/releases/download/${OSP_COMPOSE_VERSION}/docker-compose-linux-${arch}"
  tmp="$(mktemp)"
  log "downloading compose ${OSP_COMPOSE_VERSION} (${arch})"
  curl -fsSL --retry 5 --retry-delay 5 -o "$tmp" "$url"
  if ! echo "${sum}  ${tmp}" | sha256sum -c - >/dev/null; then
    rm -f "$tmp"
    log "compose checksum mismatch — refusing to install"
    return 1
  fi
  install -d -m 0755 /usr/local/lib/docker/cli-plugins
  install -m 0755 "$tmp" /usr/local/lib/docker/cli-plugins/docker-compose
  rm -f "$tmp"
}

# ── 3. Docker daemon: log rotation, and never start without the data volume ──────────
install -d -m 0755 /etc/docker /etc/systemd/system/docker.service.d
docker_changed=0
if ! cmp -s "$HERE/docker-daemon.json" /etc/docker/daemon.json; then
  install -m 0644 "$HERE/docker-daemon.json" /etc/docker/daemon.json
  docker_changed=1
fi
# Containers with `restart: unless-stopped` are restarted by dockerd itself, bypassing
# opaltakt.service. If the data volume failed to mount, PostgreSQL would then initialise a
# fresh, empty cluster on the root disk. Tie dockerd to the mount so that cannot happen.
cat > /etc/systemd/system/docker.service.d/10-opaltakt.conf <<EOF
[Unit]
RequiresMountsFor=${OSP_DATA_DIR}
EOF

# deploy.sh logs in to ECR with the instance role (a 12-hour token); keep it root-only.
install -d -m 0700 /root/.docker

# ── 4. Data volume ───────────────────────────────────────────────────────────────────
# On Nitro instances an EBS volume shows up as /dev/nvmeXn1 regardless of the attachment
# name; the stable handle is the NVMe serial, which is the volume id without its dash.
resolve_data_device() {
  local serial="${OSP_DATA_VOLUME_ID//-/}" dev name ser
  dev="/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${serial}"
  if [[ -b "$dev" ]]; then
    readlink -f "$dev"
    return 0
  fi
  while read -r name ser; do
    if [[ "$ser" == "$serial" ]]; then
      echo "/dev/$name"
      return 0
    fi
  done < <(lsblk -dn -o NAME,SERIAL 2>/dev/null)
  # Xen-based instance types keep the attachment name (as sdf or xvdf). Only trust it
  # when no NVMe EBS device exists at all, i.e. this is definitely not a Nitro instance.
  if ! compgen -G "/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_*" >/dev/null; then
    for dev in /dev/xvdf /dev/sdf; do
      if [[ -b "$dev" ]]; then
        readlink -f "$dev"
        return 0
      fi
    done
  fi
  return 1
}

mount_data_volume() {
  if mountpoint -q "$OSP_DATA_DIR"; then
    return 0
  fi
  local dev="" fstype uuid i
  # The volume is attached by a separate API call after the instance starts; wait for it.
  for i in $(seq 1 120); do
    dev="$(resolve_data_device)" && break
    dev=""
    sleep 5
  done
  if [[ -z "$dev" ]]; then
    log "data volume ${OSP_DATA_VOLUME_ID} did not appear within 10 minutes"
    return 1
  fi
  udevadm settle || true
  fstype="$(blkid -o value -s TYPE "$dev" 2>/dev/null || true)"
  if [[ -z "$fstype" ]]; then
    # No filesystem signature. Refuse to format anything that still looks used:
    # a partition table, child devices, or any other low-level signature.
    if [[ -n "$(blkid -p -o value -s PTTYPE "$dev" 2>/dev/null || true)" ]] ||
      [[ "$(lsblk -n -o NAME "$dev" | wc -l)" -ne 1 ]] ||
      [[ -n "$(wipefs -n "$dev" 2>/dev/null || true)" ]]; then
      log "data volume $dev has no filesystem but is not blank — refusing to format"
      return 1
    fi
    log "formatting blank data volume $dev (xfs)"
    mkfs.xfs -L opaltakt-data "$dev"
    udevadm settle || true
    fstype=xfs
  fi
  if [[ "$fstype" != "xfs" ]]; then
    log "data volume $dev carries unexpected filesystem '$fstype' — refusing to touch it"
    return 1
  fi
  uuid="$(blkid -o value -s UUID "$dev")"
  [[ -n "$uuid" ]] || { log "cannot read the UUID of $dev"; return 1; }
  install -d -m 0755 "$OSP_DATA_DIR"
  # `nofail`: a missing volume must not drop the box into emergency mode (SSM would be
  # unreachable); docker.service's RequiresMountsFor keeps the stack down instead.
  sed -i "\|[[:space:]]${OSP_DATA_DIR}[[:space:]]|d" /etc/fstab
  echo "UUID=${uuid} ${OSP_DATA_DIR} xfs defaults,noatime,nofail,x-systemd.device-timeout=120s 0 2" >> /etc/fstab
  systemctl daemon-reload
  mount "$OSP_DATA_DIR"
}

mount_data_volume
mountpoint -q "$OSP_DATA_DIR" || { log "data volume is not mounted"; exit 1; }
# Picks up a larger `dataVolumeGb` after the volume was grown; a no-op otherwise.
xfs_growfs "$OSP_DATA_DIR" >/dev/null 2>&1 || true

# ── 5. Swap ──────────────────────────────────────────────────────────────────────────
if [[ "$OSP_SWAP_GB" =~ ^[0-9]+$ ]] && ((OSP_SWAP_GB > 0)); then
  if [[ ! -f /swapfile ]]; then
    log "creating ${OSP_SWAP_GB} GiB swap file"
    dd if=/dev/zero of=/swapfile bs=1M count=$((OSP_SWAP_GB * 1024)) status=none
    chmod 0600 /swapfile
    mkswap /swapfile >/dev/null
  fi
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw,nofail 0 0' >> /etc/fstab
  swapon --show=NAME --noheadings | grep -qx /swapfile || swapon /swapfile
  cat > /etc/sysctl.d/90-opaltakt.conf <<EOF
vm.swappiness = 10
EOF
  sysctl -q -p /etc/sysctl.d/90-opaltakt.conf || true
fi

# ── 6. Automatic security updates ────────────────────────────────────────────────────
install -m 0644 "$HERE/dnf-automatic.conf" /etc/dnf/automatic.conf
systemctl enable --now dnf-automatic.timer

# ── 7. No SSH: administration is SSM Session Manager only ────────────────────────────
systemctl disable --now sshd.service sshd.socket >/dev/null 2>&1 || true

# ── 8. Helper scripts, systemd units, log rotation ───────────────────────────────────
install -m 0755 "$HERE/opaltakt-sync" /usr/local/sbin/opaltakt-sync
install -m 0755 "$HERE/opaltakt-run" /usr/local/sbin/opaltakt-run
for unit in opaltakt.service opaltakt-backup.service opaltakt-backup.timer; do
  install -m 0644 "$HERE/$unit" "/etc/systemd/system/$unit"
done
install -m 0644 "$HERE/logrotate.conf" /etc/logrotate.d/opaltakt
systemctl daemon-reload

systemctl enable docker.service
if ! systemctl is-active --quiet docker.service; then
  systemctl start docker.service
elif ((docker_changed)); then
  # `live-restore` keeps the containers running across the daemon restart.
  systemctl restart docker.service
fi
install_compose

# ── 9. CloudWatch agent (optional) ───────────────────────────────────────────────────
if [[ -n "$OSP_LOG_GROUP" ]]; then
  cw_tmp="$(mktemp)"
  sed "s|__LOG_GROUP__|${OSP_LOG_GROUP}|g" "$HERE/cloudwatch-agent.json" > "$cw_tmp"
  if ! cmp -s "$cw_tmp" /etc/opaltakt/cloudwatch-agent.json; then
    install -m 0644 "$cw_tmp" /etc/opaltakt/cloudwatch-agent.json
    /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl \
      -a fetch-config -m ec2 -s -c file:/etc/opaltakt/cloudwatch-agent.json >/dev/null ||
      log "WARNING: CloudWatch agent configuration failed (logs are not shipped)"
  fi
  rm -f "$cw_tmp"
  systemctl enable amazon-cloudwatch-agent.service >/dev/null 2>&1 || true
fi

# ── 10. Deploy files, then the units that depend on them ─────────────────────────────
/usr/local/sbin/opaltakt-sync --deploy-only

# Enabled, not started: the first start is the first release (`infra/bin/release.sh`),
# which needs the images and the two operator-managed secrets to exist. From then on the
# unit brings the stack up on every boot.
systemctl enable opaltakt.service
systemctl enable --now opaltakt-backup.timer

log "done"
