#!/bin/bash
# Runs the virtual machine in the foreground. Its console goes to the output. Nothing can connect to it.
set -euo pipefail
folder=${1:?worker-vm/run.sh <folder>}
exec qemu-system-x86_64 \
  -nodefaults -no-user-config -display none -monitor none -serial stdio \
  -sandbox on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny \
  -machine q35,accel=kvm -cpu host,svm=off,vmx=off -smp "$(cat "$folder/cpus")" -m "${VM_MEMORY:-12G}" \
  -drive "file=$folder/disk.raw,format=raw,if=virtio,discard=unmap" \
  -drive "file=$folder/seed.img,format=raw,if=virtio,readonly=on" \
  -device virtio-rng-pci \
  -netdev user,id=net,ipv6=off -device virtio-net-pci,netdev=net,romfile=
