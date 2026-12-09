import path from "node:path";

/** Everything the panel keeps (database, secret key, uploads, build folders). A host folder in production. */
export const DATA_DIR = process.env.TDP_DATA_DIR ?? "/data";
export const PORT = Number(process.env.TDP_PORT ?? 3000);
export const VERSION = process.env.TDP_VERSION ?? "0.3.0";

/** The router (Caddy) is controlled through a Unix socket shared only with the panel, never over the network. */
export const CADDY_SOCKET = process.env.TDP_CADDY_SOCKET ?? "/run/tdp/caddy-admin.sock";
export const DOCKER_SOCKET = process.env.TDP_DOCKER_SOCKET ?? "/var/run/docker.sock";

// Fixed names the installer's compose file uses too.
export const PANEL_CONTAINER = "tdp-panel";
export const ROUTER_CONTAINER = "tdp-router";
export const TUNNEL_CONTAINER = "tdp-tunnel";
/** Apps and the router only. Apps can't reach the panel or the router's controls from here. */
export const NET_APPS = "tdp-net-apps";
/** Router and panel only, so the router can serve the panel's own domain. */
export const NET_PANEL = "tdp-net-panel";
/** Router and the Cloudflare tunnel only. */
export const NET_EDGE = "tdp-net-edge";

export const APP_IMAGE_REPO = "tdp-app";
export const APP_CONTAINER_PREFIX = "tdp-app-";
/** Images kept per app after a deploy, so a rollback doesn't need a rebuild. */
export const KEEP_IMAGES = 3;

export const DB_FILE = path.join(DATA_DIR, "deploy.db");
export const KEY_FILE = path.join(DATA_DIR, "secret.key");
export const SETUP_CODE_FILE = path.join(DATA_DIR, "setup-code");
export const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
export const BUILDS_DIR = path.join(DATA_DIR, "builds");
/** Database dumps, one folder per database. */
export const BACKUPS_DIR = path.join(DATA_DIR, "backups");

export const DB_CONTAINER_PREFIX = "tdp-db-";
/** Automatic backups kept per database (manual ones count too). */
export const KEEP_BACKUPS = 10;

/**
 * How the installer wired the router to the outside, so setup only offers what works here:
 * "public" (the router owns ports 80 and 443), "nginx" (an Nginx already on the server owns them and
 * forwards to the router on localhost) or "tunnel" (no ports at all).
 */
export const ROUTER_MODE = (["public", "nginx", "tunnel"] as const).find((m) => m === process.env.TDP_ROUTER_MODE) ?? "tunnel";
/** In Nginx mode: the panel writes the wanted domains here, and a helper on the server applies them. */
export const NGINX_DIR = path.join(DATA_DIR, "nginx");

/** Limits for builds and apps, so they can't slow down whatever else runs on the server. */
export const BUILD_MEMORY_MB = Number(process.env.TDP_BUILD_MEMORY_MB ?? 2048);
export const MAX_CPUS = Number(process.env.TDP_MAX_CPUS ?? 0); // 0 = half of the machine's CPUs

export const SESSION_DAYS = 7;
export const MAX_UPLOAD_BYTES = 300 * 1024 * 1024;
export const MAX_LOG_BYTES = 1024 * 1024;
