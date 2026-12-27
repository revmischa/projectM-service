#!/bin/bash
# Sets up the virtual machine, as root in there. It can be cut off anywhere, and then starts over.
set -euxo pipefail
export HOME=/root DEBIAN_FRONTEND=noninteractive
# shellcheck source=/dev/null
. /etc/worker/settings
node=v24.24.0
node_sha256=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
app=/opt/worker

dpkg --configure -a
apt-get update
apt-get install --fix-broken -y --no-install-recommends docker.io docker-buildx git xz-utils

curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/$node/node-$node-linux-x64.tar.xz"
echo "$node_sha256  /tmp/node.tar.xz" | sha256sum --check --quiet
tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1
rm /tmp/node.tar.xz

# What was being written when the power went can be left as empty files. Docker and pnpm would use those again.
systemctl stop docker.socket docker containerd
rm -rf "$app" /root/.local/share/pnpm /var/lib/docker /var/lib/containerd
systemctl start containerd docker

git init -q "$app"
git -C "$app" fetch -q --depth 1 https://github.com/revmischa/projectM-service.git "$COMMIT"
git -C "$app" checkout -q FETCH_HEAD
cd "$app"
npm install -g "$(node -p 'require("./package.json").packageManager')"
pnpm install --prod --frozen-lockfile
scripts/fetch-presets.sh
docker build -t projectm-renderer renderer
docker builder prune -af

id worker > /dev/null 2>&1 ||
  useradd --system --user-group --groups docker --home-dir /var/lib/worker --create-home worker
chown worker: /etc/worker/token
mkdir -p data/work
chown worker: data data/work

mkdir -p /etc/systemd/journald.conf.d
printf '[Journal]\nMaxFileSec=1day\nMaxRetentionSec=29day\n' > /etc/systemd/journald.conf.d/worker.conf
systemctl restart systemd-journald

# Docker runs as root in here. The wall around it is the virtual machine, which holds nothing else.
cat > /etc/systemd/system/worker.service <<EOF
[Unit]
Description=Renders videos
Requires=docker.service
After=docker.service network-online.target
Wants=network-online.target

[Service]
User=worker
WorkingDirectory=$app
Environment=ALLOW_ROOT_DOCKER=true WORKER_TOKEN_FILE=/etc/worker/token
EnvironmentFile=/etc/worker/settings
ExecStart=/usr/local/bin/node src/worker-main.ts
Restart=always
RestartSec=10
StandardOutput=journal+console

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable worker
sync
touch /etc/worker/done
systemctl start worker
