#!/bin/bash
# First-boot setup, rendered by provision.py. Runs once as root. The instance has no SSH: it updates itself from
# the "staging-latest" GitHub release (see update.sh) and its logs are in /var/log/ingest-bootstrap.log.
set -euo pipefail
install -m 600 /dev/null /var/log/ingest-bootstrap.log
exec > >(tee -a /var/log/ingest-bootstrap.log) 2>&1
set -x

mkdir -p /opt/ingest
cd /opt/ingest

# 2 GB swap: the instance has 1 GB of memory.
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

dnf install -y docker jq
systemctl enable --now docker
mkdir -p /usr/local/lib/docker/cli-plugins
curl -fsSL https://github.com/docker/compose/releases/download/v2.29.7/docker-compose-linux-x86_64 -o /usr/local/lib/docker/cli-plugins/docker-compose
chmod +x /usr/local/lib/docker/cli-plugins/docker-compose

# Settings given at launch. Readable by root only.
umask 077
cat > /opt/ingest/instance.env <<'ENVEOF'
__INSTANCE_ENV__
ENVEOF

set +x  # keep secrets out of the log
# Secrets generated once and kept: changing the database password or encryption key later would lock the data.
if [ ! -f /opt/ingest/generated.env ]; then
  {
    echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
    echo "CREDENTIALS_ENCRYPTION_KEY=$(openssl rand -base64 32)"
    echo "METRICS_TOKEN=$(openssl rand -hex 24)"
    echo "S3_ACCESS_KEY_ID=ingest$(openssl rand -hex 4)"
    echo "S3_SECRET_ACCESS_KEY=$(openssl rand -hex 24)"
  } > /opt/ingest/generated.env
fi
umask 022
set -x

cat > /opt/ingest/update.sh <<'UPDATEEOF'
__UPDATE_SH__
UPDATEEOF
chmod +x /opt/ingest/update.sh

cat > /etc/systemd/system/ingest-update.service <<'SVCEOF'
[Unit]
Description=Update and start the ingestion stack
After=docker.service network-online.target
[Service]
Type=oneshot
ExecStart=/opt/ingest/update.sh
SVCEOF
cat > /etc/systemd/system/ingest-update.timer <<'TIMEREOF'
[Unit]
Description=Check for a new staging release every 5 minutes
[Timer]
OnBootSec=1min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
TIMEREOF
systemctl daemon-reload
systemctl enable --now ingest-update.timer
systemctl start ingest-update.service || true
