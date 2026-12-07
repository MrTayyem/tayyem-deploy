#!/usr/bin/env bash
# Tayyem Deploy installer for Linux (Debian, Ubuntu, Raspberry Pi OS; amd64 and arm64).
#
#   curl -fsSL https://apps.tayyem.dev/deploy/install.sh | sudo bash
#
# Installs Docker if needed, starts the panel and the router, and prints the address and the
# one-time setup code. Run it again to update; your apps and settings are kept.
#
# Options (environment variables):
#   TDP_IMAGE=...        panel image to run (default: the published one)
#   TDP_SKIP_PULL=1      use an image that's already loaded on this machine
#   TDP_PANEL_PORT=7070  port for opening the panel before its domain works
set -euo pipefail

TDP_IMAGE="${TDP_IMAGE:-ghcr.io/mrtayyem/tayyem-deploy:latest}"
TDP_PANEL_PORT="${TDP_PANEL_PORT:-7070}"
APP_DIR=/opt/tayyem-deploy
DATA_DIR=/var/lib/tayyem-deploy

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
info() { printf '  %s\n' "$*"; }
fail() { printf '\033[31mError:\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "Run this as root, for example: curl -fsSL <url> | sudo bash"
[ "$(uname -s)" = "Linux" ] || fail "This installer is for Linux. Windows support is coming later."
case "$(uname -m)" in
  x86_64|aarch64|arm64) ;;
  *) fail "This processor ($(uname -m)) isn't supported. Tayyem Deploy needs a 64-bit system (amd64 or arm64)." ;;
esac

bold "Tayyem Deploy installer"

# ---- Docker ---------------------------------------------------------------------------------------
if ! command -v docker >/dev/null 2>&1; then
  info "Installing Docker (this takes a few minutes)…"
  curl -fsSL https://get.docker.com -o /tmp/get-docker.sh
  sh /tmp/get-docker.sh >/tmp/tayyem-deploy-docker.log 2>&1 || fail "Docker install failed, see /tmp/tayyem-deploy-docker.log"
  rm -f /tmp/get-docker.sh
fi
systemctl enable --now docker >/dev/null 2>&1 || true
docker compose version >/dev/null 2>&1 || fail "Docker Compose is missing. Install the docker-compose-plugin package and run this again."
info "Docker $(docker version --format '{{.Server.Version}}') is ready."

# ---- Memory limits (Raspberry Pi OS turns them off by default) ---------------------------------------
NEEDS_REBOOT=0
if [ -f /sys/fs/cgroup/cgroup.controllers ] && ! grep -qw memory /sys/fs/cgroup/cgroup.controllers; then
  CMDLINE=""
  for f in /boot/firmware/cmdline.txt /boot/cmdline.txt; do [ -f "$f" ] && CMDLINE="$f" && break; done
  if [ -n "$CMDLINE" ]; then
    if ! grep -q "cgroup_enable=memory" "$CMDLINE"; then
      cp "$CMDLINE" "$CMDLINE.bak-tayyem-deploy"
      sed -i '1 s/$/ cgroup_enable=memory cgroup_memory=1/' "$CMDLINE"
    fi
    NEEDS_REBOOT=1
  else
    info "Warning: this system doesn't support memory limits, so one app could use all the memory."
  fi
fi

# ---- How this machine is reached ---------------------------------------------------------------------
HOST_IP="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}')"
PUBLIC_IP="$(curl -fsS --max-time 8 https://cloudflare.com/cdn-cgi/trace 2>/dev/null | sed -n 's/^ip=//p' || true)"
if [ -n "$HOST_IP" ] && [ "$HOST_IP" = "$PUBLIC_IP" ]; then
  # A server with its own public address: the router takes ports 80 and 443, and the panel's
  # setup port stays private to this machine (reach it through an SSH tunnel).
  HAS_PUBLIC_IP=1
  PANEL_BIND="127.0.0.1"
  for port in 80 443; do
    if ss -ltnH "( sport = :$port )" 2>/dev/null | grep -q . && ! docker ps --format '{{.Names}}' | grep -qx tdp-router; then
      fail "Port $port is already used by another program (often nginx or apache). Tayyem Deploy's router needs ports 80 and 443."
    fi
  done
else
  # A home server behind a router: visitors come through a Cloudflare tunnel, so no ports are
  # opened, and the panel can be opened from the local network for setup.
  HAS_PUBLIC_IP=0
  PANEL_BIND="0.0.0.0"
fi

# ---- Files ---------------------------------------------------------------------------------------------
install -d -m 0755 "$APP_DIR"
install -d -m 0700 "$DATA_DIR" "$DATA_DIR/panel" "$DATA_DIR/router-data" "$DATA_DIR/router-config"

cat >"$APP_DIR/router-initial.json" <<'JSON'
{
  "admin": { "listen": "unix//run/tdp/caddy-admin.sock" },
  "apps": { "http": { "servers": { "main": {
    "listen": [":80"],
    "automatic_https": { "disable": true },
    "routes": [{ "handle": [{ "handler": "static_response", "status_code": 503, "body": "Tayyem Deploy is starting." }] }]
  } } } }
}
JSON

if [ "$HAS_PUBLIC_IP" = 1 ]; then
  ROUTER_PORTS='    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"'
else
  ROUTER_PORTS=""
fi

cat >"$APP_DIR/compose.yml" <<YAML
# Written by the Tayyem Deploy installer. Run the installer again instead of editing this file.
name: tayyem-deploy

services:
  router:
    image: caddy:2-alpine
    container_name: tdp-router
    restart: unless-stopped
    command: ["caddy", "run", "--resume", "--config", "/etc/tdp/router-initial.json"]
$ROUTER_PORTS
    volumes:
      - ./router-initial.json:/etc/tdp/router-initial.json:ro
      - $DATA_DIR/router-data:/data
      - $DATA_DIR/router-config:/config
      - admin-socket:/run/tdp
    networks: [apps, panel, edge]
    mem_limit: 256m
    logging: { driver: json-file, options: { max-size: "10m", max-file: "3" } }

  panel:
    image: $TDP_IMAGE
    container_name: tdp-panel
    restart: unless-stopped
    depends_on: [router]
    environment:
      TDP_HOST_IP: "$HOST_IP"
    ports:
      - "$PANEL_BIND:$TDP_PANEL_PORT:3000"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - $DATA_DIR/panel:/data
      - admin-socket:/run/tdp
    networks: [panel]
    mem_limit: 768m
    logging: { driver: json-file, options: { max-size: "10m", max-file: "3" } }

networks:
  apps: { name: tdp-net-apps }
  panel: { name: tdp-net-panel }
  edge: { name: tdp-net-edge }

volumes:
  admin-socket: {}
YAML

# ---- The tdp command -------------------------------------------------------------------------------------
cat >/usr/local/bin/tdp <<'SH'
#!/usr/bin/env bash
# Tayyem Deploy helper. Run "tdp help".
set -euo pipefail
cd /opt/tayyem-deploy
case "${1:-help}" in
  status)     docker compose ps; echo; docker ps --filter label=tdp.managed=1 --format 'table {{.Names}}\t{{.Status}}\t{{.Image}}' ;;
  logs)       docker compose logs --tail "${2:-100}" -f panel ;;
  setup-code)
    [ "$(id -u)" -eq 0 ] || { echo "Run it with sudo: sudo tdp setup-code" >&2; exit 1; }
    cat /var/lib/tayyem-deploy/panel/setup-code 2>/dev/null || echo "Setup is already finished." ;;
  restart)    docker compose restart ;;
  update)     docker compose pull panel router && docker compose up -d ;;
  uninstall)
    echo "This stops Tayyem Deploy and removes the panel, the router and every app it runs."
    echo "Your data folder /var/lib/tayyem-deploy is kept unless you delete it yourself."
    read -r -p "Type UNINSTALL to continue: " answer </dev/tty
    [ "$answer" = "UNINSTALL" ] || { echo "Cancelled."; exit 1; }
    docker ps -aq --filter label=tdp.managed=1 | xargs -r docker rm -f
    docker compose down
    rm -f /usr/local/bin/tdp
    echo "Removed. DNS records and the Cloudflare tunnel stay in your Cloudflare account; delete them there if you no longer need them." ;;
  *) echo "Usage: tdp status | logs [lines] | setup-code | restart | update | uninstall" ;;
esac
SH
chmod 0755 /usr/local/bin/tdp

# ---- Start -----------------------------------------------------------------------------------------------
cd "$APP_DIR"
if [ "${TDP_SKIP_PULL:-0}" != 1 ]; then
  info "Downloading Tayyem Deploy…"
  docker compose pull --quiet
fi
docker compose up -d --remove-orphans --quiet-pull >/dev/null 2>&1 || { docker compose up -d --remove-orphans; fail "Starting the containers failed (see above)."; }
info "Starting…"

for _ in $(seq 1 60); do
  if curl -fsS --max-time 2 "http://127.0.0.1:$TDP_PANEL_PORT/api/state" >/dev/null 2>&1; then break; fi
  sleep 2
done
curl -fsS --max-time 2 "http://127.0.0.1:$TDP_PANEL_PORT/api/state" >/dev/null 2>&1 || fail "The panel didn't start. See: tdp logs"

echo
bold "Tayyem Deploy is running."
CODE="$(cat "$DATA_DIR/panel/setup-code" 2>/dev/null || true)"
if [ -n "$CODE" ]; then
  if [ "$HAS_PUBLIC_IP" = 1 ]; then
    info "Finish setup from your computer. Open an SSH tunnel to this server:"
    info "    ssh -L $TDP_PANEL_PORT:localhost:$TDP_PANEL_PORT <you>@$PUBLIC_IP"
    info "then open http://localhost:$TDP_PANEL_PORT"
  else
    info "Finish setup in a browser on the same network: http://$HOST_IP:$TDP_PANEL_PORT"
  fi
  echo
  bold "  Setup code: $CODE"
  echo
  info "You'll need a Cloudflare API token for your domain."
else
  info "Setup was already done. Open your panel's address, or http://$HOST_IP:$TDP_PANEL_PORT on this network."
fi
if [ "$NEEDS_REBOOT" = 1 ]; then
  echo
  bold "One more step: restart this machine (sudo reboot) to turn on memory limits for apps."
  info "Everything starts again by itself after the restart."
fi
