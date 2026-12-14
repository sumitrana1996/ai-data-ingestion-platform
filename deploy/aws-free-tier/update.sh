#!/bin/bash
# Runs on the instance every 5 minutes. Downloads a new staging release when there is one, then makes sure
# the stack is running with the current settings. Safe to run by hand: sudo /opt/ingest/update.sh
set -euo pipefail
cd /opt/ingest
exec 9>/var/lock/ingest-update.lock
flock -n 9 || exit 0

REPO="$(grep '^GITHUB_REPO=' instance.env | cut -d= -f2-)"
meta="$(curl -fsS "https://api.github.com/repos/${REPO}/releases/tags/staging-latest" || true)"
if [ -n "$meta" ] && [ "$(echo "$meta" | jq -r '.id // empty')" != "" ]; then
  stamp="$(echo "$meta" | jq -r '(.id|tostring) + "/" + (.assets | map(.updated_at) | max)')"
  if [ "$stamp" != "$(cat .stamp 2>/dev/null || true)" ]; then
    rm -rf dl && mkdir dl
    echo "$meta" | jq -r '.assets[] | .name + " " + .browser_download_url' | while read -r name url; do
      curl -fsSL "$url" -o "dl/$name"
    done
    for f in dl/*.tar.gz; do gunzip -c "$f" | docker load; done
    cp dl/compose.yml dl/Caddyfile .
    echo "$stamp" > .stamp.new
  fi
fi
[ -f compose.yml ] || exit 0   # nothing released yet

# The public address comes from the instance's current public IP (it changes if the instance is stopped and started).
token="$(curl -fsS -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')"
ip="$(curl -fsS -H "X-aws-ec2-metadata-token: $token" http://169.254.169.254/latest/meta-data/public-ipv4)"
host="${ip//./-}.sslip.io"
umask 077
{
  grep -v '^GITHUB_REPO=' instance.env
  cat generated.env
  echo "SITE_ADDRESS=${host}"
  echo "PUBLIC_URL=https://${host}"
} > .env
umask 022

# Only touch the running stack when something changed or a service is down (the one-off migrate step re-runs on every up).
envhash="$(sha256sum .env | cut -d' ' -f1)"
running="$(docker compose --env-file .env ps --status running -q | wc -l)"
if [ -f .stamp.new ] || [ "$envhash" != "$(cat .envhash 2>/dev/null || true)" ] || [ "$running" -lt 7 ]; then
  docker compose --env-file .env up -d --remove-orphans
  echo "$envhash" > .envhash
fi
[ -f .stamp.new ] && mv .stamp.new .stamp
docker image prune -f >/dev/null 2>&1 || true
echo "ingest stack is up at https://${host}"
