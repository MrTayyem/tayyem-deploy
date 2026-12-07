# Tayyem Deploy

Deploy apps to your own Linux server from a web page: from a GitHub repository, a Docker image or a
zip. Tayyem Deploy builds the app, runs it in its own container with a memory limit, creates the
Cloudflare DNS record, and handles HTTPS. No nginx files to write.

- **Home servers** (behind a router): visitors come through a Cloudflare tunnel. No open ports.
- **Servers with a public IP**: DNS points at the server, and the router gets HTTPS certificates
  from Let's Encrypt.

## Install

```
curl -fsSL https://apps.tayyem.dev/deploy/install.sh | sudo bash
```

The installer prints the panel's address and a one-time setup code. Setup asks for a Cloudflare API
token with **Zone → DNS → Edit** for your domain (plus **Account → Cloudflare Tunnel → Edit** for a
home server), the panel's address, and your login.

On the server: `sudo tdp status | logs | setup-code | restart | update | uninstall`.

## How it's built

| Part | What it does |
|---|---|
| `panel/` | Web UI (React) and API (Node 24, Fastify, SQLite). Builds and runs apps through Docker. |
| Router | Caddy. The panel loads its whole configuration through a Unix socket only the two share. |
| Tunnel | `cloudflared`, started by the panel in tunnel mode. |
| `install.sh` | Installs Docker if needed, writes `/opt/tayyem-deploy/compose.yml`, starts everything. |

Apps run on their own network (`tdp-net-apps`) with the router only, so they can't reach the panel
or the router's controls. Secrets (Cloudflare token, git tokens, environment variables) are stored
encrypted with a key file kept next to the database in `/var/lib/tayyem-deploy/panel`.

## Develop

```
cd panel && npm install
npm test          # unit tests
npm run typecheck
npm run build     # web UI into dist/web
```
