#!/usr/bin/env bash
# Prepare a plain Ubuntu host (24.04+) for the OpalTakt Compose stack. Idempotent; run as
# root. Contains no secret and no environment-specific value — everything is an argument.
#
#   sudo ./ubuntu-bootstrap.sh --data-device /dev/nvme1n1 [--data-dir /var/lib/opaltakt] [--swap-gb 2]
#
# What it does: installs Docker + the compose plugin, fail2ban and unattended security
# upgrades; formats the data device ONLY when it carries no filesystem, partition table
# or other signature, and mounts it (by UUID, nofail) on the data dir; makes Docker wait
# for that mount; creates a swap file; configures Docker log rotation.
set -euo pipefail

DATA_DEVICE="" DATA_DIR="/var/lib/opaltakt" SWAP_GB=2
while [[ $# -gt 0 ]]; do
  case "$1" in
    --data-device) DATA_DEVICE="${2:-}"; shift 2 ;;
    --data-dir)    DATA_DIR="${2:-}"; shift 2 ;;
    --swap-gb)     SWAP_GB="${2:-}"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[[ $EUID -eq 0 ]] || { echo "run as root" >&2; exit 1; }
[[ -n "$DATA_DEVICE" && -b "$DATA_DEVICE" ]] || { echo "--data-device must be a block device" >&2; exit 2; }
[[ "$DATA_DIR" == /* ]] || { echo "--data-dir must be absolute" >&2; exit 2; }

step() { printf '\n==> %s\n' "$*"; }

step "packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq docker.io docker-compose-v2 fail2ban unattended-upgrades python3 curl >/dev/null

step "data volume"
if findmnt -rn "$DATA_DIR" >/dev/null; then
  echo "$DATA_DIR is already mounted"
else
  if [[ -z "$(blkid -s TYPE -o value "$DATA_DEVICE" || true)" ]] \
     && [[ "$(lsblk -nr "$DATA_DEVICE" | wc -l)" -eq 1 ]] \
     && [[ -z "$(wipefs -n "$DATA_DEVICE")" ]]; then
    echo "formatting blank device $DATA_DEVICE as ext4"
    mkfs.ext4 -q -L opaltakt-data "$DATA_DEVICE"
    udevadm settle
  else
    echo "$DATA_DEVICE is not blank — not formatting"
  fi
  [[ "$(blkid -s TYPE -o value "$DATA_DEVICE")" == ext4 ]] \
    || { echo "$DATA_DEVICE does not carry ext4 — refusing to continue" >&2; exit 1; }
  uuid="$(blkid -s UUID -o value "$DATA_DEVICE")"
  install -d -m 0755 "$DATA_DIR"
  grep -q "UUID=$uuid " /etc/fstab || echo "UUID=$uuid $DATA_DIR ext4 defaults,nofail,noatime 0 2" >>/etc/fstab
  systemctl daemon-reload
  mount "$DATA_DIR"
fi
findmnt -rn "$DATA_DIR" >/dev/null || { echo "$DATA_DIR is not mounted" >&2; exit 1; }

step "docker"
install -d -m 0755 /etc/docker /etc/systemd/system/docker.service.d
cat >/etc/docker/daemon.json <<'JSON'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "5" },
  "live-restore": true,
  "no-new-privileges": true
}
JSON
# Never let PostgreSQL initialise an empty cluster on the root disk because the data
# volume failed to mount.
cat >/etc/systemd/system/docker.service.d/opaltakt-data.conf <<UNIT
[Unit]
RequiresMountsFor=$DATA_DIR
UNIT
systemctl daemon-reload
systemctl enable -q docker
systemctl restart docker

step "swap"
if [[ "$SWAP_GB" -gt 0 ]] && ! swapon --noheadings --show=NAME | grep -qx /swapfile; then
  fallocate -l "${SWAP_GB}G" /swapfile
  chmod 600 /swapfile
  mkswap -q /swapfile
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >>/etc/fstab
fi
echo 'vm.swappiness=10' >/etc/sysctl.d/60-opaltakt.conf
sysctl -q --system

step "fail2ban + unattended upgrades"
cat >/etc/fail2ban/jail.d/opaltakt-sshd.local <<'JAIL'
[sshd]
enabled = true
maxretry = 5
findtime = 10m
bantime = 1h
JAIL
systemctl enable -q --now fail2ban
systemctl restart fail2ban
cat >/etc/apt/apt.conf.d/20auto-upgrades <<'APT'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT
systemctl enable -q --now unattended-upgrades

step "done"
docker --version
docker compose version
findmnt -rn -o SOURCE,TARGET,FSTYPE "$DATA_DIR"
swapon --show=NAME,SIZE --noheadings || true
