#!/bin/bash
# Makes the disks of the virtual machine in a new folder. Needs no root. The machine sets itself up when it
# starts for the first time, see guest.sh.
set -euo pipefail
umask 077

usage='SERVICE_URL=https://... FILES_URL=https://... WORKER_TOKEN_FILE=... COMMIT=... worker-vm/build.sh <image> <folder>'
image=${1:?$usage}
folder=${2:?$usage}
here=$(dirname "$(readlink -f "$0")")
# shellcheck source=worker-vm/image.env
. "$here/image.env"

# They end up in a script and in the settings of a unit, so only what a URL, a commit and a number need.
check() {
  [[ $2 =~ ^$3$ ]] || { echo "$1 is missing or not valid" >&2; exit 1; }
}
origin='https://[a-z0-9.-]+'
check SERVICE_URL "${SERVICE_URL:-}" "$origin"
check FILES_URL "${FILES_URL:-}" "$origin"
check COMMIT "${COMMIT:-}" '[0-9a-f]{40}'
check VM_CPUS "${VM_CPUS:=12}" '[1-9][0-9]*'
check DISK_GB "${DISK_GB:=60}" '[1-9][0-9]*'
token=$(cat "${WORKER_TOKEN_FILE:?$usage}")
check 'The token' "$token" '[A-Za-z0-9_+/=-]{32,}'

echo "$sha256  $image" | sha256sum --check --quiet
mkdir "$folder"
qemu-img convert -f qcow2 -O raw "$image" "$folder/disk.raw"
qemu-img resize -q -f raw "$folder/disk.raw" "${DISK_GB}G"
echo "$VM_CPUS" > "$folder/cpus"

seed=$(mktemp -d)
trap 'rm -rf "$seed"' EXIT
echo "instance-id: worker-$COMMIT-$(date +%s)" > "$seed/meta-data"
indent() { sed 's/^/      /'; }
{
  cat <<EOF
#cloud-config
hostname: worker
ssh_pwauth: false
disable_root: true
users: []
write_files:
  - path: /etc/worker/settings
    permissions: '0644'
    content: |
      SERVICE_URL=$SERVICE_URL
      FILES_URL=$FILES_URL
      RENDERER_CPUS=$VM_CPUS
      COMMIT=$COMMIT
  - path: /etc/worker/token
    permissions: '0600'
    content: |
      $token
  - path: /etc/worker/guest.sh
    permissions: '0755'
    content: |
EOF
  indent < "$here/guest.sh"
  cat <<EOF
  - path: /etc/systemd/system/worker-setup.service
    content: |
      [Unit]
      Description=Sets up the worker, and tries again until it worked
      ConditionPathExists=!/etc/worker/done
      After=network-online.target
      Wants=network-online.target
      StartLimitIntervalSec=0
      [Service]
      Type=oneshot
      ExecStart=/etc/worker/guest.sh
      Restart=on-failure
      RestartSec=30
      # Later and later, up to an hour.
      RestartSteps=6
      RestartMaxDelaySec=3600
      StandardOutput=journal+console
      StandardError=journal+console
      [Install]
      WantedBy=multi-user.target
runcmd:
  - &setup [sh, -c, 'if [ -s /etc/systemd/system/worker-setup.service ]; then systemctl enable --now --no-block worker-setup; fi']
# Runs at every start, unlike the one above. The first start may have been cut off before that one.
bootcmd:
  - *setup
EOF
} > "$seed/user-data"
truncate -s 1M "$folder/seed.img"
mkfs.vfat -n CIDATA "$folder/seed.img" > /dev/null
mcopy -i "$folder/seed.img" "$seed/user-data" "$seed/meta-data" ::
