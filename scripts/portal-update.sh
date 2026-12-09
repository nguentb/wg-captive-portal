#!/usr/bin/env bash
set -euo pipefail

REPO="${WG_CAPTIVE_PORTAL_REPO:-nguentb/wg-captive-portal}"
BRANCH="${WG_CAPTIVE_PORTAL_BRANCH:-main}"
TARBALL_URL="${WG_CAPTIVE_PORTAL_TARBALL_URL:-https://github.com/${REPO}/archive/refs/heads/${BRANCH}.tar.gz}"
INSTALL_DIR="${INSTALL_DIR:-/opt/wg-captive-portal}"
SERVICE_NAME="${SERVICE_NAME:-wg-captive-portal}"
DOMAIN="${DOMAIN:-}"
UPSTREAM="${UPSTREAM:-127.0.0.1:8080}"
TMP_DIR=""

log() {
  printf '[portal-update] %s\n' "$*"
}

fail() {
  printf '[portal-update] ERROR: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage:
  portal-update [--branch main] [--repo owner/repo] [--domain domain.com]

Options:
  --branch BRANCH       GitHub branch, default main.
  --repo OWNER/REPO     GitHub repo, default nguentb/wg-captive-portal.
  --domain DOMAIN       Only used to create nginx HTTP config if it is missing.

Environment overrides:
  INSTALL_DIR=/opt/wg-captive-portal
  SERVICE_NAME=wg-captive-portal
  UPSTREAM=127.0.0.1:8080
EOF
}

cleanup() {
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

while [[ $# -gt 0 ]]; do
  case "$1" in
    --branch)
      BRANCH="${2:-}"
      TARBALL_URL="https://github.com/${REPO}/archive/refs/heads/${BRANCH}.tar.gz"
      shift 2
      ;;
    --repo)
      REPO="${2:-}"
      TARBALL_URL="https://github.com/${REPO}/archive/refs/heads/${BRANCH}.tar.gz"
      shift 2
      ;;
    --domain)
      DOMAIN="${2:-}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fail "Unknown option: $1"
      ;;
  esac
done

[[ "${EUID}" -eq 0 ]] || fail "Please run as root: sudo portal-update"
[[ -n "$INSTALL_DIR" && "$INSTALL_DIR" != "/" ]] || fail "Refusing unsafe INSTALL_DIR: ${INSTALL_DIR}"

if command -v apt-get >/dev/null 2>&1; then
  log "Ensuring required packages"
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl tar nginx nodejs npm
fi

command -v curl >/dev/null 2>&1 || fail "curl is required"
command -v tar >/dev/null 2>&1 || fail "tar is required"
command -v node >/dev/null 2>&1 || fail "nodejs is required"

NODE_MAJOR="$(node -p 'parseInt(process.versions.node.split(".")[0], 10)' 2>/dev/null || echo 0)"
if [[ "$NODE_MAJOR" -lt 18 ]]; then
  fail "Node.js 18+ is required; current version is $(node -v 2>/dev/null || echo unknown)"
fi

TMP_DIR="$(mktemp -d)"
log "Downloading ${TARBALL_URL}"
curl -fsSL "$TARBALL_URL" -o "$TMP_DIR/source.tar.gz"
tar -xzf "$TMP_DIR/source.tar.gz" -C "$TMP_DIR"
SRC_DIR="$(find "$TMP_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
[[ -n "$SRC_DIR" && -f "$SRC_DIR/server.js" && -f "$SRC_DIR/index.html" && -f "$SRC_DIR/noti.html" ]] || fail "Downloaded archive is not wg-captive-portal"
node --check "$SRC_DIR/server.js"
node --check "$SRC_DIR/backup-relay.js"
node --check "$SRC_DIR/portal-backup.js"
npm ci --omit=dev --prefix "$SRC_DIR"

BACKUP_DIR="$TMP_DIR/previous"
install -d -m 0700 "$BACKUP_DIR"
for name in index.html noti.html server.js backup-relay.js portal-backup.js package.json package-lock.json; do
  [[ -f "$INSTALL_DIR/$name" ]] && cp -a "$INSTALL_DIR/$name" "$BACKUP_DIR/$name"
done
[[ -d "$INSTALL_DIR/control" ]] && cp -a "$INSTALL_DIR/control" "$BACKUP_DIR/control"
[[ -d "$INSTALL_DIR/node_modules/ws" ]] && cp -a "$INSTALL_DIR/node_modules/ws" "$BACKUP_DIR/ws"

log "Updating application files in ${INSTALL_DIR}"
install -d -m 0755 "$INSTALL_DIR"
install -m 0644 "$SRC_DIR/index.html" "$INSTALL_DIR/index.html"
install -m 0644 "$SRC_DIR/noti.html" "$INSTALL_DIR/noti.html"
install -m 0755 "$SRC_DIR/server.js" "$INSTALL_DIR/server.js"
install -m 0644 "$SRC_DIR/backup-relay.js" "$INSTALL_DIR/backup-relay.js"
install -m 0644 "$SRC_DIR/portal-backup.js" "$INSTALL_DIR/portal-backup.js"
install -d -m 0755 "$INSTALL_DIR/control"
install -m 0644 "$SRC_DIR/control/"* "$INSTALL_DIR/control/"
install -m 0644 "$SRC_DIR/package.json" "$INSTALL_DIR/package.json"
install -m 0644 "$SRC_DIR/package-lock.json" "$INSTALL_DIR/package-lock.json"
install -d -m 0755 "$INSTALL_DIR/node_modules"
cp -a "$SRC_DIR/node_modules/ws" "$INSTALL_DIR/node_modules/"
install -m 0755 "$SRC_DIR/scripts/ssl-install.sh" /usr/local/sbin/ssl-install
install -m 0755 "$SRC_DIR/scripts/portal-update.sh" /usr/local/sbin/portal-update
install -m 0755 "$SRC_DIR/scripts/portal-uninstall.sh" /usr/local/sbin/portal-uninstall

log "Updating systemd unit"
install -m 0644 "$SRC_DIR/systemd/wg-captive-portal.service" "/etc/systemd/system/${SERVICE_NAME}.service"
systemctl daemon-reload

NGINX_SITE="/etc/nginx/sites-available/${SERVICE_NAME}"
NGINX_ENABLED="/etc/nginx/sites-enabled/${SERVICE_NAME}"
if [[ ! -f "$NGINX_SITE" ]]; then
  log "Creating missing nginx HTTP config"
  install -d -m 0755 /etc/nginx/sites-available /etc/nginx/sites-enabled
  install -m 0644 "$SRC_DIR/nginx.conf" "$NGINX_SITE"
  if [[ -n "$DOMAIN" ]]; then
    sed -i "s/server_name _;/server_name ${DOMAIN};/" "$NGINX_SITE"
  fi
  ln -sfn "$NGINX_SITE" "$NGINX_ENABLED"
fi

if [[ -f "$NGINX_SITE" ]] && grep -Eq '^[[:space:]]*return[[:space:]]+30(1|2|7|8)[[:space:]]+https://.*\$request_uri;[[:space:]]*$' "$NGINX_SITE"; then
  log "Removing legacy nginx HTTPS redirect from port 80"
  NGINX_MIGRATION_FILE="$(mktemp)"
  awk -v upstream="$UPSTREAM" '
    /^[[:space:]]*return[[:space:]]+30(1|2|7|8)[[:space:]]+https:\/\/.*\$request_uri;[[:space:]]*$/ {
      print "    add_header Cache-Control \"no-store, no-cache, must-revalidate, proxy-revalidate\" always;"
      print "    add_header Pragma \"no-cache\" always;"
      print "    add_header Expires \"0\" always;"
      print ""
      print "    location / {"
      print "        proxy_http_version 1.1;"
      print "        proxy_set_header Host $host;"
      print "        proxy_set_header X-Real-IP $remote_addr;"
      print "        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;"
      print "        proxy_set_header X-Forwarded-Proto $scheme;"
      print "        proxy_pass http://" upstream ";"
      print "    }"
      next
    }
    { print }
  ' "$NGINX_SITE" > "$NGINX_MIGRATION_FILE"
  install -m 0644 "$NGINX_MIGRATION_FILE" "$NGINX_SITE"
  rm -f "$NGINX_MIGRATION_FILE"
fi
if ! grep -qF 'location = /api/v1/backups' "$NGINX_SITE"; then
  NGINX_BACKUP_FILE="$(mktemp)"
  awk -v upstream="$UPSTREAM" '
    /^[[:space:]]*location \/[[:space:]]*\{/ {
      print "    location = /api/v1/backups {"
      print "        client_max_body_size 40m;"
      print "        proxy_request_buffering off;"
      print "        proxy_read_timeout 150s;"
      print "        proxy_set_header X-Forwarded-Proto $scheme;"
      print "        proxy_pass http://" upstream ";"
      print "    }"
    }
    { print }
  ' "$NGINX_SITE" > "$NGINX_BACKUP_FILE"
  install -m 0644 "$NGINX_BACKUP_FILE" "$NGINX_SITE"
  rm -f "$NGINX_BACKUP_FILE"
fi
if ! grep -qF 'location = /admin/control/stream' "$NGINX_SITE"; then
  NGINX_STREAM_FILE="$(mktemp)"
  awk -v upstream="$UPSTREAM" '
    /^[[:space:]]*location \/[[:space:]]*\{/ {
      print "    location = /admin/control/stream {"
      print "        proxy_http_version 1.1;"
      print "        proxy_set_header Upgrade $http_upgrade;"
      print "        proxy_set_header Connection \"upgrade\";"
      print "        proxy_set_header Host $http_host;"
      print "        proxy_set_header X-Forwarded-Proto $scheme;"
      print "        proxy_read_timeout 75s;"
      print "        proxy_pass http://" upstream ";"
      print "    }"
    }
    { print }
  ' "$NGINX_SITE" > "$NGINX_STREAM_FILE"
  install -m 0644 "$NGINX_STREAM_FILE" "$NGINX_SITE"
  rm -f "$NGINX_STREAM_FILE"
fi
log "Restarting services"
systemctl enable "$SERVICE_NAME" >/dev/null
systemctl restart "$SERVICE_NAME"
HEALTH_OK=0
for _ in {1..10}; do
  if curl -fsS "http://${UPSTREAM}/" >/dev/null; then
    HEALTH_OK=1
    break
  fi
  sleep 1
done
if [[ "$HEALTH_OK" != "1" ]]; then
  log "Health check failed; restoring previous application files"
  for name in index.html noti.html server.js backup-relay.js portal-backup.js package.json package-lock.json; do
    rm -f "$INSTALL_DIR/$name"
    [[ -f "$BACKUP_DIR/$name" ]] && cp -a "$BACKUP_DIR/$name" "$INSTALL_DIR/$name"
  done
  if [[ -d "$BACKUP_DIR/control" ]]; then cp -a "$BACKUP_DIR/control/." "$INSTALL_DIR/control/"; fi
  if [[ -d "$BACKUP_DIR/ws" ]]; then cp -a "$BACKUP_DIR/ws/." "$INSTALL_DIR/node_modules/ws/"; fi
  systemctl restart "$SERVICE_NAME" || true
  fail "Updated portal failed local HTTP health check and was rolled back"
fi
if command -v nginx >/dev/null 2>&1; then
  nginx -t
  systemctl reload nginx
fi

log "Update complete"
log "Admin: /admin"
log "SSL installer: sudo ssl-install"
log "Uninstall: sudo portal-uninstall"
