# Tayyem Deploy

Deploy apps to your own Linux server from a web page (guide: https://services.tayyem.dev/deploy): from a GitHub repository, a Docker image or a
zip. Tayyem Deploy builds the app, runs it in its own container with a memory limit, creates the
Cloudflare DNS record, and handles HTTPS. No nginx files to write.

- **Builds by itself:** a Dockerfile; Java (Spring Boot and others, Maven or Gradle, Java 8 to 25);
  Node.js; front-ends (Vite, React, Angular, ...); plain websites.
- **Databases:** MySQL, PostgreSQL and Redis in one click, with their data in a Docker volume,
  daily backups (download and restore), and import from a `.sql` / `.sql.gz` dump. Linking one to an
  app adds `SPRING_DATASOURCE_*`, `DATABASE_URL` and `DB_*` (or `REDIS_*`) to its environment.
- **Configuration:** environment variables (paste or upload a `.env`, mark some for the build too),
  config files written into the container (like `/app/config/application.properties`), and saved
  folders that survive deploys (uploads and the like).
- **Addresses:** a main address plus more per app, on any domain of your Cloudflare account, or on a
  domain whose DNS is elsewhere (the panel shows the record to add and checks it). Extra addresses
  can show the app or redirect to the main one.

The installer picks how visitors reach the server (override with `TDP_MODE=...`):

| Mode | When | How |
|---|---|---|
| `tunnel` | Home servers, anything behind a router | A Cloudflare tunnel. No open ports. |
| `public` | A public or static IP, ports 80 and 443 free | DNS points at the server; the router gets Let's Encrypt certificates itself. |
| `nginx` | A server that already runs Nginx | The router stays on `127.0.0.1:8480`. For each address, Tayyem Deploy writes one Nginx site in `/etc/nginx/tayyem-deploy/` and gets its certificate with certbot. |

For a static IP behind NAT (port forwarding to this machine), install with `TDP_MODE=public`.

## Install

```
curl -fsSL https://apps.tayyem.dev/deploy/install.sh | sudo bash
```

The installer prints the panel's address and a one-time setup code. Setup asks for a Cloudflare API
token with **Zone → DNS → Edit** for your domain (plus **Account → Cloudflare Tunnel → Edit** for a
home server), the panel's address, and your login.

On the server: `sudo tdp status | logs | setup-code | restart | update | nginx | uninstall`.

### Nginx mode, in detail

- Nginx gets one include, `/etc/nginx/conf.d/tayyem-deploy.conf`, which loads only
  `/etc/nginx/tayyem-deploy/*.conf`. Nothing else in Nginx is changed.
- The panel writes the wanted addresses to `/var/lib/tayyem-deploy/panel/nginx/desired.json`.
  systemd (`tdp-nginx-sync.path`, plus a 10-minute timer) runs `/usr/local/lib/tayyem-deploy/nginx-sync`,
  which writes the sites, gets certificates (`certbot --webroot`, names `tdp-<domain>`), and reloads
  Nginx **only after `nginx -t` passes**. If the test fails, the previous files are put back.
- An address that another Nginx site on the server already serves is never taken.
- `sudo tdp nginx` applies everything now and prints each site's state; the panel shows the same
  under Settings → Nginx sites.
- `tdp uninstall` removes the include, the sites and the `tdp-*` certificates, and leaves every
  other site alone.

### Java and Spring Boot

A project with `pom.xml` or `build.gradle(.kts)` (and no Dockerfile) is built with its own `mvnw` /
`gradlew` when it has one, tests skipped, with the dependency cache kept between builds. The Java
version comes from the build file (`<java.version>`, toolchain, `sourceCompatibility`) or the app's
settings. The jar runs on an Eclipse Temurin JRE with `-Dserver.port=$PORT` and
`-XX:MaxRAMPercentage=75`, so give Java apps 512 MB to 1 GB. Set `JAVA_OPTS` to change JVM options
and `SPRING_PROFILES_ACTIVE` to pick a profile.

### Databases

Each database is a container (`tdp-db-<name>`) on the apps network, never published to the internet.
Optionally it gets a port on the server's `127.0.0.1`, for a database tool through `ssh -L`. Backups
are gzipped `mysqldump` / `pg_dump` files in `/var/lib/tayyem-deploy/panel/backups/`, made daily
(the newest 10 kept) and before every restore.

## How it's built

| Part | What it does |
|---|---|
| `panel/` | Web UI (React) and API (Node 24, Fastify, SQLite). Builds and runs apps through Docker. |
| Router | Caddy. The panel loads its whole configuration through a Unix socket only the two share. |
| Tunnel | `cloudflared`, started by the panel in tunnel mode. |
| `install.sh` | Installs Docker if needed, writes `/opt/tayyem-deploy/compose.yml`, starts everything. |

Builds run in their own BuildKit container (`tdp-builder`) limited to 2 GB (`TDP_BUILD_MEMORY_MB`)
and half the CPUs (`TDP_MAX_CPUS`); apps get the same CPU cap plus their own memory limit, so the
tool can share a server with other services.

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

## License

MIT, see [LICENSE](LICENSE). Security reports: see [SECURITY.md](SECURITY.md).
