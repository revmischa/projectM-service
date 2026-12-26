#!/bin/bash
# Sets up the worker's virtual machine on Ubuntu 24.04. Run it again to replace the machine with a new one,
# such as for another commit. What it adds to this computer, and `remove` takes away again:
#   - the packages below, which stay
#   - the user trackmelt-worker, in the group kvm
#   - /var/lib/trackmelt-worker, with the disk
#   - /etc/trackmelt-worker and /etc/systemd/system/trackmelt-worker.service
#   - a log of its own that keeps nothing for longer than 30 days, set in /etc/systemd/journald@trackmelt-worker.conf
#   - a table in the firewall that only concerns that user
set -euo pipefail
# Not the one of the caller, which packages would take over.
umask 022
name=trackmelt-worker
home=/var/lib/$name
etc=/etc/$name
unit=/etc/systemd/system/$name.service
log=/etc/systemd/journald@$name.conf
here=$(dirname "$(readlink -f "$0")")
# shellcheck source=worker-vm/image.env
. "$here/image.env"
[[ $EUID == 0 ]] || { echo 'Run it with sudo' >&2; exit 1; }

if [[ ${1:-} == remove ]]; then
  systemctl disable --now "$name" 2>/dev/null || true
  nft delete table inet trackmelt_worker 2>/dev/null || true
  systemctl stop "systemd-journald@$name.socket" "systemd-journald-varlink@$name.socket" \
    "systemd-journald@$name.service" 2>/dev/null || true
  rm -rf "$home" "$etc" "$unit" "$log" "/var/log/journal/$(cat /etc/machine-id).$name"
  systemctl daemon-reload
  if id "$name" > /dev/null 2>&1; then userdel "$name"; fi
  echo 'Removed. The packages of QEMU are still there.'
  exit
fi

[[ -e /dev/kvm ]] || { echo 'Virtual machines are off in the BIOS' >&2; exit 1; }
[[ $(readlink -f /etc/resolv.conf) == /run/systemd/resolve/stub-resolv.conf ]] ||
  { echo 'This needs the DNS of systemd-resolved' >&2; exit 1; }
apt-get update
apt-get install -y --no-install-recommends qemu-system-x86 qemu-utils dosfstools mtools nftables curl
id "$name" > /dev/null 2>&1 ||
  useradd --system --user-group --groups kvm --home-dir "$home" --shell /usr/sbin/nologin "$name"

# The machine's user owns nothing here but the finished disks. Root never works in a folder of theirs while
# a program of theirs runs.
install -d -m 755 "$etc" "$home"
install -d -m 700 "$home/build"
install -m 755 "$here/run.sh" "$here/firewall.nft" "$etc"
image=$home/build/ubuntu.img
if [[ ! -e $image ]]; then
  curl -fLo "$image.part" "$release/ubuntu-24.04-server-cloudimg-amd64.img"
  echo "$sha256  $image.part" | sha256sum --check --quiet
  mv "$image.part" "$image"
fi
rm -rf "$home/build/vm"
"$here/build.sh" "$image" "$home/build/vm"
chown -R "$name:$name" "$home/build/vm"

printf '[Journal]\nStorage=persistent\nMaxFileSec=1day\nMaxRetentionSec=29day\nSystemMaxUse=1G\n' > "$log"
cat > "$unit" <<EOF
[Unit]
Description=Virtual machine that renders videos
After=network-online.target
Wants=network-online.target

[Service]
User=$name
LogNamespace=$name
# It has to work, or the machine doesn't start.
ExecStartPre=+/usr/sbin/nft -f $etc/firewall.nft
ExecStart=$etc/run.sh $home/vm
Restart=always
RestartSec=30
Nice=10
IPAddressAllow=127.0.0.53
IPAddressDeny=127.0.0.0/8 link-local multicast 10.0.0.0/8 100.64.0.0/10 172.16.0.0/12 192.168.0.0/16 ::/0
MemoryMax=14G
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
ReadWritePaths=$home/vm
ProtectHome=yes
InaccessiblePaths=-/mnt -/media -/srv -/run/docker.sock -/run/tailscale -/run/dbus/system_bus_socket
PrivateTmp=yes
PrivateIPC=yes
ProtectProc=invisible
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictSUIDSGID=yes
RestrictRealtime=yes
RestrictAddressFamilies=AF_INET AF_UNIX
LockPersonality=yes
DevicePolicy=closed
DeviceAllow=/dev/kvm rw

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl stop "$name"
rm -rf "$home/vm"
mv "$home/build/vm" "$home/vm"
systemctl enable --now "$name"
echo "It sets itself up now. Watch it with: journalctl --namespace=$name -f"
