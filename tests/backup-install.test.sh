#!/usr/bin/env bash
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
for file in install-remote portal-update ssl-install; do
  bash -n "$repo/scripts/$file.sh"
done
export NGINX_SITE="$tmp/site" UPSTREAM=127.0.0.1:8080
cat > "$NGINX_SITE" <<'EOF'
server {
    listen 80;
    server_name portal.example.com;
    location / {
        proxy_pass http://127.0.0.1:8080;
    }
}
server {
    listen 443 ssl;
    ssl_certificate /keep/cert.pem;
    location / {
        proxy_pass http://127.0.0.1:8080;
    }
}
EOF
sed -n "/^if ! grep -qF 'location = \/api\/v1\/backups'/,/^fi$/p" "$repo/scripts/portal-update.sh" > "$tmp/migrate.sh"
[[ -s "$tmp/migrate.sh" ]]
bash "$tmp/migrate.sh"
[[ "$(grep -cF 'location = /api/v1/backups' "$NGINX_SITE")" == 2 ]]
[[ "$(grep -cF 'client_max_body_size 40m' "$NGINX_SITE")" == 2 ]]
grep -qF 'proxy_set_header X-Forwarded-Proto $scheme;' "$NGINX_SITE"
grep -qF 'ssl_certificate /keep/cert.pem;' "$NGINX_SITE"
cp "$NGINX_SITE" "$tmp/once"
bash "$tmp/migrate.sh"
cmp "$tmp/once" "$NGINX_SITE"
grep -qF 'EnvironmentFile=-/etc/wg-captive-portal-backup.env' "$repo/systemd/wg-captive-portal.service"
for file in install-remote portal-update; do
  grep -qF 'install -m 0644 "$SRC_DIR/backup-relay.js" "$INSTALL_DIR/backup-relay.js"' "$repo/scripts/$file.sh"
done
echo 'Backup installer: module deployment, persistent config and idempotent HTTP/HTTPS nginx migration passed'
